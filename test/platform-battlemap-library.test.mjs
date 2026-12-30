import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  cleanBattlemapTitle,
  filterAndSortBattlemaps,
  inferCategoryFromMeta,
  normalizeBattlemapSettings,
  slugifyCategoryId,
} from "../builtin-addons/wargame/page/domain/battlemap-library.js";
import {
  assertSafeRemoteUrl,
  createBattlemapLibraryService,
  isPrivateOrReservedIp,
  probeImageDimensionsFromBuffer,
} from "../builtin-addons/wargame/server/battlemap-library.mjs";
import {
  createBattlemapSourcesService,
  decodeHtmlEntities,
} from "../builtin-addons/wargame/server/battlemap-sources.mjs";
import {
  AI_MODEL_CATALOG,
  evaluateAiHardwareCapabilities,
} from "../src/server/ai-hardware.mjs";
import {
  LOCAL_MODEL_REPOS,
} from "../builtin-addons/wargame/server/ai-local-models.mjs";

// Minimal valid WebM (VP8) builder using ffmpeg (plays natively in open-source headless Chromium)
function makeMinimalWebm(tmpDir) {
  const outPath = path.join(tmpDir, "tiny-loop-test.webm");
  execFileSync("ffmpeg", [
    "-y",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "color=c=#22c55e:s=64x64:d=0.6:r=15",
    "-c:v", "libvpx",
    "-b:v", "120k",
    "-an",
    outPath,
  ], { timeout: 10000 });
  return fs.readFileSync(outPath);
}

// Minimal valid PNG builder (specific width & height in IHDR)
function makeMinimalPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8; // bit depth
  ihdr[17] = 2; // RGB
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdr, iend]);
}

// Minimal valid ZIP archive builder (Stored or Deflate)
function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.path, "utf8");
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data);
    const compressed = e.deflate ? deflateRawSync(raw) : raw;
    const method = e.deflate ? 8 : 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    chunks.push(lh, nameBuf, compressed);

    central.push({ nameBuf, method, compressedLen: compressed.length, rawLen: raw.length, offset });
    offset += 30 + nameBuf.length + compressed.length;
  }

  const centralStart = offset;
  for (const c of central) {
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(c.method, 10);
    cd.writeUInt32LE(c.compressedLen, 20);
    cd.writeUInt32LE(c.rawLen, 24);
    cd.writeUInt16LE(c.nameBuf.length, 28);
    cd.writeUInt32LE(c.offset, 42);
    chunks.push(cd, c.nameBuf);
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

test("domain: category inference, slugify, settings normalization, filtering & sorting", () => {
  assert.equal(slugifyCategoryId("Wüste & Höhlen"), "wueste-hoehlen");
  assert.equal(cleanBattlemapTitle("dark_forest_ambush-m9k2p8a1.png"), "dark forest ambush");
  assert.equal(inferCategoryFromMeta({ title: "Goblin Crypt Level 2" }), "dungeon");
  assert.equal(inferCategoryFromMeta({ title: "Starship Engine Corridor" }), "scifi");
  assert.equal(inferCategoryFromMeta({ title: "Rusty Tavern Courtyard" }), "town");
  assert.equal(inferCategoryFromMeta({ title: "Snowy Glacier Pass", source: "polyhaven" }), "desert-ice");
  assert.equal(inferCategoryFromMeta({ title: "Aerial Grass Rock", source: "polyhaven" }), "wargame-mat");
  assert.equal(inferCategoryFromMeta({ title: "Flowing Lava", mediaType: "video" }), "desert-ice");
  assert.equal(inferCategoryFromMeta({ title: "Looping Ambient", mediaType: "video" }), "animated");

  const norm = normalizeBattlemapSettings({ fit: "cover", rotationDeg: 90, brightness: 0.85, gridCols: 30, gridRows: 20 });
  assert.deepEqual(norm, { fit: "cover", rotationDeg: 90, brightness: 0.85, gridCols: 30, gridRows: 20 });

  const sample = [
    { name: "b.png", title: "Beta Crypt", category: "dungeon", mediaType: "image", favorite: false, sizeBytes: 500, addedAt: "2026-01-01T00:00:00Z", lastUsedAt: "2026-01-02T00:00:00Z", tags: ["undead"] },
    { name: "a.mp4", title: "Alpha Forest", category: "forest", mediaType: "video", favorite: true, sizeBytes: 9000, addedAt: "2026-01-03T00:00:00Z", lastUsedAt: null, tags: ["trees"] },
    { name: "c.png", title: "Gamma Ruins", category: "ruins", mediaType: "image", favorite: false, sizeBytes: 1200, addedAt: "2026-01-04T00:00:00Z", lastUsedAt: "2026-01-05T00:00:00Z", tags: ["war"] },
  ];

  assert.deepEqual(filterAndSortBattlemaps(sample, { sortBy: "recent-used" }).map(x => x.name), ["c.png", "b.png", "a.mp4"]);
  assert.deepEqual(filterAndSortBattlemaps(sample, { sortBy: "favorites" }).map(x => x.name), ["a.mp4", "c.png", "b.png"]);
  assert.deepEqual(filterAndSortBattlemaps(sample, { sortBy: "name-asc" }).map(x => x.name), ["a.mp4", "b.png", "c.png"]);
  assert.deepEqual(filterAndSortBattlemaps(sample, { sortBy: "size-desc" }).map(x => x.name), ["a.mp4", "c.png", "b.png"]);
  assert.deepEqual(filterAndSortBattlemaps(sample, { category: "animated" }).map(x => x.name), ["a.mp4"]);
  assert.deepEqual(filterAndSortBattlemaps(sample, { category: "favorites" }).map(x => x.name), ["a.mp4"]);
  assert.deepEqual(filterAndSortBattlemaps(sample, { query: "undead" }).map(x => x.name), ["b.png"]);
  assert.deepEqual(filterAndSortBattlemaps(sample, { mediaType: "video" }).map(x => x.name), ["a.mp4"]);
});

test("library storage: PNG probe, ZIP pack extraction, Universal VTT (.dd2vtt), categories & settings persistence", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-bm-lib-"));
  try {
    const svc = createBattlemapLibraryService({ battlemapsDir: tmpDir, enableThumbnails: false });

    // 1. Direct PNG upload with dimension probing & auto-category
    const png1 = makeMinimalPng(1920, 1080);
    assert.deepEqual(probeImageDimensionsFromBuffer(png1), { width: 1920, height: 1080, ext: ".png" });
    const up1 = await svc.ingestBuffer(png1, { filename: "goblin-crypt-level1.png" });
    assert.equal(up1.item.width, 1920);
    assert.equal(up1.item.height, 1080);
    assert.equal(up1.item.category, "dungeon");
    assert.equal(up1.item.mediaType, "image");

    // 2. Universal VTT (.dd2vtt) upload extracts embedded image + gridCols/gridRows
    const uvttJson = JSON.stringify({
      format: 0.3,
      resolution: { map_origin: { x: 0, y: 0 }, map_size: { x: 28, y: 18 }, pixels_per_grid: 70 },
      image: makeMinimalPng(1960, 1260).toString("base64"),
    });
    const upUvtt = await svc.ingestBuffer(Buffer.from(uvttJson, "utf8"), { filename: "frost-tavern.dd2vtt" });
    assert.equal(upUvtt.item.width, 1960);
    assert.equal(upUvtt.item.height, 1260);
    assert.equal(upUvtt.item.category, "town");
    assert.equal(upUvtt.item.settings.gridCols, 28);
    assert.equal(upUvtt.item.settings.gridRows, 18);
    assert.ok(upUvtt.item.tags.includes("uvtt"));

    // 3. ZIP map pack extraction ignores __MACOSX and path traversal entries
    const zipBuf = buildZip([
      { path: "__MACOSX/._junk.png", data: makeMinimalPng(10, 10) },
      { path: "../../evil.png", data: makeMinimalPng(10, 10) },
      { path: "maps/desert-canyon.png", data: makeMinimalPng(1600, 1200), deflate: true },
      { path: "maps/ruined-fortress.png", data: makeMinimalPng(2000, 1400), deflate: false },
    ]);
    const upZip = await svc.ingestBuffer(zipBuf, { filename: "battle-pack.zip" });
    assert.equal(upZip.items.length, 2);
    assert.equal(upZip.items[0].width, 1600);
    assert.equal(upZip.items[1].width, 2000);

    // 4. Custom category create -> assign -> delete reassigns map to uncategorized
    const catAdded = await svc.addCategory("Curse of Strahd");
    assert.equal(catAdded.category.id, "curse-of-strahd");
    const updated = await svc.updateItem(up1.item.name, {
      title: "Death House Basement",
      category: "curse-of-strahd",
      favorite: true,
      tags: ["boss", "horror"],
    });
    assert.equal(updated.title, "Death House Basement");
    assert.equal(updated.category, "curse-of-strahd");
    assert.equal(updated.favorite, true);
    assert.deepEqual(updated.tags, ["boss", "horror"]);

    // 5. Remembered per-map settings & lastUsedAt
    const touched = await svc.recordMapSettingsBySrc(up1.item.src, { rotationDeg: 90, fit: "cover", brightness: 0.9 }, { touchUsed: true });
    assert.equal(touched.settings.rotationDeg, 90);
    assert.equal(touched.settings.fit, "cover");
    assert.ok(touched.lastUsedAt);

    // Reload fresh service instance against same directory to verify disk persistence!
    const svc2 = createBattlemapLibraryService({ battlemapsDir: tmpDir, enableThumbnails: false });
    const reloaded = await svc2.list();
    assert.equal(reloaded.items.length, 4);
    const reloadedHouse = reloaded.items.find(x => x.name === up1.item.name);
    assert.equal(reloadedHouse.title, "Death House Basement");
    assert.equal(reloadedHouse.settings.rotationDeg, 90);

    // Removing custom category reassigns its maps to uncategorized
    await svc2.removeCategory("curse-of-strahd");
    const afterCatDel = await svc2.list();
    assert.equal(afterCatDel.items.find(x => x.name === up1.item.name).category, "uncategorized");

    // Delete item removes file & metadata
    const del = await svc2.deleteItem(up1.item.name);
    assert.equal(del.removed, true);
    assert.equal(fs.existsSync(path.join(tmpDir, up1.item.name)), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SSRF safety guard rejects private, loopback, metadata & non-HTTP URLs", async () => {
  assert.equal(isPrivateOrReservedIp("127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("10.0.0.5"), true);
  assert.equal(isPrivateOrReservedIp("169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("192.168.1.20"), true);
  assert.equal(isPrivateOrReservedIp("::1"), true);
  assert.equal(isPrivateOrReservedIp("8.8.8.8"), false);

  for (const bad of ["http://127.0.0.1/a.png", "http://localhost:3000/a.png", "http://169.254.169.254/latest", "file:///etc/passwd"]) {
    await assert.rejects(() => assertSafeRemoteUrl(bad));
  }
});

test("online sources: Dyson Logos (battlemap-only filters), Dice Grimorium, Custom JSON & GitHub (no texture providers)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-bm-src-"));
  try {
    const samplePng = makeMinimalPng(1024, 1024);
    const diceZip = buildZip([
      { path: "Snowy-River-Gridless.png", data: Buffer.concat([samplePng, Buffer.alloc(30_000, 1)]) },
      { path: "tiny-logo.png", data: samplePng },
    ]);
    const requestedUrls = [];

    const mockFetch = async (rawUrl) => {
      const url = String(rawUrl);
      requestedUrls.push(url);
      const jsonResp = (obj, headers = {}) => ({
        ok: true,
        status: 200,
        url,
        headers: new Headers({ "content-type": "application/json", ...headers }),
        json: async () => obj,
      });
      const binResp = (buf, ct = "image/png") => ({
        ok: true,
        status: 200,
        url,
        headers: new Headers({ "content-type": ct, "content-length": String(buf.length) }),
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      });

      if (url.includes("dysonlogos.blog/categories")) {
        return jsonResp([
          { id: 75205030, name: "Commercial Maps", slug: "commercial-maps", count: 746 },
          { id: 1133, name: "Maps", slug: "maps", count: 2224 },
          { id: 24673612, name: "Geomorph Mapping Challenge", slug: "geomorph-mapping-challenge", count: 217 },
        ]);
      }
      if (url.includes("dysonlogos.blog/posts")) {
        return jsonResp([
          {
            id: 4242,
            title: { rendered: "Tomb of the Iron King &#8211; Level&nbsp;1" },
            link: "https://dysonlogos.blog/2026/12/tomb/",
            date: "2026-12-01T12:00:00",
            categories: [75205030, 1133],
            content: {
              rendered: `
                <img src="https://rpgcharacters.wordpress.com/wp-content/uploads/2026/12/banner-header.png" />
                <a href="https://rpgcharacters.wordpress.com/wp-content/uploads/2026/12/tomb.jpg">jpg</a>
                <a href="https://rpgcharacters.wordpress.com/wp-content/uploads/2026/12/tomb-nogrid.png">nogrid</a>
              `,
            },
          },
        ], { "x-wp-total": "746", "x-wp-totalpages": "32" });
      }
      if (url.includes("dicegrimorium.com/wp-json/wp/v2/posts")) {
        return jsonResp([
          {
            id: 99,
            title: { rendered: "Snowy River" },
            link: "https://dicegrimorium.com/snowy-river/",
            content: {
              rendered: `
                <a href="https://dicegrimorium.com/files/SnowyRiverPublic.zip">ZIP</a>
                <img src="https://dicegrimorium.com/wp-content/uploads/2026/12/Snowy-River-683x1024.jpg" />
              `,
            },
          },
        ]);
      }
      if (url === "https://example.org/my-pack.json") {
        return jsonResp({
          schema: "tt-beamer.map-catalog.v1",
          name: "Custom Pack",
          license: "CC0",
          maps: [{ id: "m1", title: "Space Hangar", category: "scifi", downloadUrl: "https://example.org/hangar.png" }],
        });
      }
      if (url === "https://api.github.com/repos/testorg/vtt-pack") {
        return jsonResp({ default_branch: "main", license: { spdx_id: "CC-BY-4.0" } });
      }
      if (url === "https://api.github.com/repos/testorg/vtt-pack/git/trees/main?recursive=1") {
        return jsonResp({
          tree: [
            { type: "blob", path: "maps/river_bridge.webm" },
            { type: "blob", path: "docs/screenshot.png" },
          ],
        });
      }
      if (url.includes("arctic-shift.photon-reddit.com/api/posts/search")) {
        return jsonResp({
          data: [
            {
              id: "rd_img_1",
              subreddit: "battlemaps",
              title: "Sunken Temple [32x24]",
              author: "mapmaker_alex",
              url: "https://i.redd.it/sunken_temple_01.png",
              permalink: "/r/battlemaps/comments/rd_img_1/sunken_temple/",
              created_utc: 1765000300,
              preview: { images: [{ resolutions: [{ width: 640, url: "https://preview.redd.it/sunken_thumb.png?width=640&amp;s=abc" }] }] },
            },
            {
              id: "rd_gal_2",
              subreddit: "battlemaps",
              title: "Nordic Village Gallery",
              author: "nordic_maps",
              url: "https://www.reddit.com/gallery/rd_gal_2",
              is_gallery: true,
              gallery_data: { items: [{ media_id: "gal123" }] },
              media_metadata: {
                gal123: {
                  status: "valid",
                  m: "image/jpeg",
                  p: [{ x: 640, u: "https://preview.redd.it/gal123.jpg?width=640&amp;s=xyz" }],
                },
              },
              permalink: "/r/battlemaps/comments/rd_gal_2/nordic_village/",
              created_utc: 1765000200,
            },
            {
              id: "rd_vid_3",
              subreddit: "dungeondraft",
              title: "Animated River Crossing",
              author: "motion_dm",
              is_video: true,
              media: {
                reddit_video: {
                  fallback_url: "https://v.redd.it/rivervid01/CMAF_1080.mp4?source=fallback",
                },
              },
              thumbnail: "https://external-preview.redd.it/river_thumb.jpg",
              permalink: "/r/dungeondraft/comments/rd_vid_3/animated_river/",
              created_utc: 1765000400,
            },
          ],
        });
      }
      if (url.includes("v.redd.it/") && url.includes(".mp4")) {
        // Minimal valid MP4 ftyp header bytes
        const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32]);
        return binResp(fakeMp4, "video/mp4");
      }
      if (url.endsWith("SnowyRiverPublic.zip")) return binResp(diceZip, "application/zip");
      return binResp(samplePng, "image/png");
    };

    const lib = createBattlemapLibraryService({
      battlemapsDir: tmpDir,
      fetchFn: mockFetch,
      allowPrivateUrls: true,
      enableThumbnails: false,
    });
    const sources = createBattlemapSourcesService({
      fetchFn: mockFetch,
      libraryService: lib,
      allowPrivateUrls: true,
    });

    // Only real battlemap sources (no texture providers!), now including Reddit Battlemaps
    const sourceList = await sources.listSources();
    assert.deepEqual(sourceList.sources.map(s => s.id), ["dysonlogos", "dicegrimorium", "reddit"]);
    const dysonSubIds = sourceList.sources[0].subFilters.map(sf => sf.id);
    assert.ok(!dysonSubIds.includes("scifi") && !dysonSubIds.includes("modern"), "Dyson Logos must not include non-map Sci-Fi/Modern blog categories");
    assert.ok(dysonSubIds.includes("dungeon") && dysonSubIds.includes("cavern") && dysonSubIds.includes("urban"));

    // MediaType="video" filter on static image-only sources returns 0 cleanly
    const dysonVideos = await sources.browse({ source: "dysonlogos", mediaType: "video" });
    assert.equal(dysonVideos.items.length, 0);

    // Reddit adapter parses direct images, galleries (i.redd.it), and v.redd.it MP4 videos + mediaType filtering!
    const rdAll = await sources.browse({ source: "reddit", subFilter: "battlemaps", mediaType: "all" });
    assert.equal(rdAll.items.length, 3);
    const rdImgs = await sources.browse({ source: "reddit", subFilter: "battlemaps", mediaType: "image" });
    assert.equal(rdImgs.items.length, 2);
    assert.ok(rdImgs.items.some(i => i.downloadUrl === "https://i.redd.it/gal123.jpg"), "Reddit gallery must resolve to durable i.redd.it URL");
    const rdVids = await sources.browse({ source: "reddit", subFilter: "animated", mediaType: "video" });
    assert.equal(rdVids.items.length, 1);
    assert.equal(rdVids.items[0].mediaType, "video");
    assert.equal(rdVids.items[0].author, "u/motion_dm");
    const dlRdVid = await sources.downloadToLibrary(rdVids.items[0]);
    assert.equal(dlRdVid.item.mediaType, "video");
    assert.equal(dlRdVid.item.author, "u/motion_dm");
    assert.ok(dlRdVid.item.name.endsWith(".mp4"));

    assert.equal(decodeHtmlEntities("Tomb &#8211; Level&nbsp;1"), "Tomb – Level 1");

    // 1. Dyson Logos browse & download (prefers -nogrid.png, skips header banner!)
    const dyson = await sources.browse({ source: "dysonlogos", subFilter: "commercial" });
    assert.equal(dyson.items.length, 1);
    assert.equal(dyson.items[0].title, "Tomb of the Iron King – Level 1");
    assert.ok(dyson.items[0].downloadUrl.endsWith("tomb-nogrid.png"));
    assert.equal(dyson.items[0].installed, false);

    // Sub-filter "urban" intersects Maps category (1133) with urban tag (5409)
    await sources.browse({ source: "dysonlogos", subFilter: "urban" });
    assert.ok(requestedUrls.some(u => u.includes("categories=1133") && u.includes("tags=5409")));

    const dlDyson = await sources.downloadToLibrary(dyson.items[0]);
    assert.equal(dlDyson.alreadyExisted, false);
    assert.equal(dlDyson.item.author, "Dyson Logos");

    // Re-browsing shows installed: true, re-downloading deduplicates cleanly!
    const dysonAfter = await sources.browse({ source: "dysonlogos", subFilter: "commercial" });
    assert.equal(dysonAfter.items[0].installed, true);
    const dlDysonAgain = await sources.downloadToLibrary(dyson.items[0]);
    assert.equal(dlDysonAgain.alreadyExisted, true);

    // 2. Dice Grimorium downloads Public.zip & skips tiny logo
    const dg = await sources.browse({ source: "dicegrimorium" });
    assert.equal(dg.items.length, 1);
    assert.equal(dg.items[0].isZipPack, true);
    const dlDg = await sources.downloadToLibrary(dg.items[0]);
    assert.equal(dlDg.items.length, 1);
    assert.match(dlDg.item.name, /Snowy-River-Gridless/i);

    // 3. Custom JSON catalog + GitHub repo catalog
    const addedJson = await lib.addCustomCatalog({ name: "My Pack", url: "https://example.org/my-pack.json" });
    const customJsonRes = await sources.browse({ source: addedJson.catalog.id });
    assert.equal(customJsonRes.items.length, 1);
    assert.equal(customJsonRes.items[0].title, "Space Hangar");

    const addedGh = await lib.addCustomCatalog({ url: "testorg/vtt-pack" });
    assert.equal(addedGh.catalog.kind, "github");
    const ghRes = await sources.browse({ source: addedGh.catalog.id });
    assert.equal(ghRes.items.length, 1);
    assert.equal(ghRes.items[0].mediaType, "video");
    assert.match(ghRes.items[0].downloadUrl, /raw\.githubusercontent\.com\/testorg\/vtt-pack\/main\/maps\/river_bridge\.webm/);
    const ghImgsOnly = await sources.browse({ source: addedGh.catalog.id, mediaType: "image" });
    assert.equal(ghImgsOnly.items.length, 0);
    const ghVidsOnly = await sources.browse({ source: addedGh.catalog.id, mediaType: "video" });
    assert.equal(ghVidsOnly.items.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AI hardware gating: RTX 4090 unlocks all models, 12GB GPU gates 14B model, low-VRAM/CPU disables modules with notice", () => {
  // 1. RTX 4090 (24 GB VRAM) -> ALL models unlocked, Wan 14B recommended!
  const rtx4090 = evaluateAiHardwareCapabilities({
    gpus: [{ name: "NVIDIA GeForce RTX 4090", vendor: "nvidia", backend: "cuda", vramTotalMb: 24564, vramFreeMb: 23200 }],
    systemRamMb: 65536,
  });
  assert.equal(rtx4090.gpuDetected, true);
  assert.equal(rtx4090.modules.i2v.compatible, true);
  assert.equal(rtx4090.modules.i2v.recommendedModelId, "wan21-flf2v-14b-fp8");
  assert.equal(rtx4090.modules.i2v.models.every(m => m.compatible), true);
  assert.equal(rtx4090.modules.inpaint.compatible, true);
  assert.equal(rtx4090.modules.inpaint.recommendedModelId, "flux2-klein-4b", "FLUX.2 Klein 4B must be the #1 automatic default (fastest + best style + unified text-to-map)");
  assert.equal(rtx4090.modules.inpaint.models.every(m => m.compatible), true);
  assert.equal(rtx4090.modules.inpaint.models.some(m => m.id === "flux1-fill-dev-fp8"), false, "Deprecated FLUX.1-Fill must be completely removed");
  assert.equal(rtx4090.modules.inpaint.models.some(m => m.id === "dnd-battlemaps-sdxl"), false, "Legacy SDXL must be completely removed");

  // Quantization VRAM evaluation on RTX 4090 (24 GB):
  // - FLUX.2 Klein 4B recommends full unquantized BF16 (~16 GB fits natively on RTX 4090!)
  const flux24090 = rtx4090.modules.inpaint.models.find(m => m.id === "flux2-klein-4b");
  assert.equal(flux24090.recommendedQuantization, "bf16");
  assert.equal(flux24090.quantizationOptions.find(o => o.id === "bf16").exceedsVram, false);
  // - FLUX.2 Klein 9B recommends 4-bit NF4 (~12 GB fits), allows FP8 (~18 GB), warns on full BF16 (~35 GB)!
  const flux2_9b4090 = rtx4090.modules.inpaint.models.find(m => m.id === "flux2-klein-9b");
  assert.ok(flux2_9b4090, "FLUX.2 Klein 9B must be offered in inpaint model list");
  assert.equal(flux2_9b4090.compatible, true);
  assert.equal(flux2_9b4090.recommendedQuantization, "nf4");
  assert.equal(flux2_9b4090.quantizationOptions.find(o => o.id === "nf4").exceedsVram, false);
  assert.equal(flux2_9b4090.quantizationOptions.find(o => o.id === "fp8").exceedsVram, false);
  assert.equal(flux2_9b4090.quantizationOptions.find(o => o.id === "bf16").exceedsVram, true);
  assert.match(flux2_9b4090.hfLicenseUrl || "", /huggingface\.co\/black-forest-labs\/FLUX\.2-klein-9B/);
  // - Qwen-Image-Edit 2511 recommends 4-bit NF4 (~18 GB fits), warns on FP8 (~28 GB) & BF16 (~56 GB severe)!
  const qwen4090 = rtx4090.modules.inpaint.models.find(m => m.id === "qwen-image-edit-2511");
  assert.equal(qwen4090.recommendedQuantization, "nf4");
  const qNf4 = qwen4090.quantizationOptions.find(o => o.id === "nf4");
  const qFp8 = qwen4090.quantizationOptions.find(o => o.id === "fp8");
  const qBf16 = qwen4090.quantizationOptions.find(o => o.id === "bf16");
  assert.equal(qNf4.exceedsVram, false);
  assert.equal(qFp8.exceedsVram, true);
  assert.match(qFp8.warning, /28 GB VRAM/i);
  assert.equal(qBf16.exceedsVram, true);
  assert.equal(qBf16.severeOverflow, true);
  assert.match(qBf16.warning, /56 GB VRAM/i);

  // 2. 12 GB GPU (any vendor, e.g. AMD RX 6700 XT / RTX 3060 12GB) -> balanced models unlocked, 24GB 14B gated!
  const mid12 = evaluateAiHardwareCapabilities({
    gpus: [{ name: "AMD Radeon RX 6700 XT", vendor: "amd", backend: "rocm", vramTotalMb: 12288 }],
    systemRamMb: 32768,
  });
  assert.equal(mid12.modules.i2v.compatible, true);
  assert.equal(mid12.modules.i2v.models.find(m => m.id === "wan22-ti2v-5b")?.compatible, true);
  const big14b = mid12.modules.i2v.models.find(m => m.id === "wan21-flf2v-14b-fp8");
  assert.equal(big14b?.compatible, false);
  assert.match(big14b?.reason || "", /Needs at least 22 GB VRAM/i);

  // 3. 4 GB GPU / CPU-only -> modules disabled with clear Hardware requirements not met reason!
  const low4 = evaluateAiHardwareCapabilities({
    gpus: [{ name: "NVIDIA GeForce GTX 1650", vendor: "nvidia", backend: "cuda", vramTotalMb: 4096 }],
    systemRamMb: 16384,
  });
  assert.equal(low4.modules.i2v.compatible, false);
  assert.equal(low4.modules.inpaint.compatible, false);
  assert.match(low4.modules.i2v.reason, /Hardware requirements not met/i);
  assert.match(low4.modules.inpaint.reason, /Hardware requirements not met/i);

  const cpuOnly = evaluateAiHardwareCapabilities({ gpus: [], systemRamMb: 16384 });
  assert.equal(cpuOnly.gpuDetected, false);
  assert.equal(cpuOnly.modules.i2v.compatible, false);
  assert.equal(cpuOnly.modules.inpaint.compatible, false);
});

test("Local AI model catalog: accurate disk space metadata and no 236 GB LTX archive bloat", () => {
  const ltxRepo = LOCAL_MODEL_REPOS["ltx-video-distilled"];
  assert.ok(ltxRepo, "ltx-video-distilled repo entry must exist");
  assert.notEqual(ltxRepo.hfRepoId, "Lightricks/LTX-Video", "Must NOT download the 236 GB multi-checkpoint Lightricks/LTX-Video archive");
  assert.equal(ltxRepo.hfRepoId, "Lightricks/LTX-Video-0.9.5");
  assert.ok(Array.isArray(ltxRepo.ignorePatterns) && ltxRepo.ignorePatterns.includes("media/*"));
  assert.ok(ltxRepo.estBytes > 20 * 1024 ** 3 && ltxRepo.estBytes < 30 * 1024 ** 3, "LTX-Video 0.9.5 must be ~24 GB, not 236 GB");

  for (const modKey of ["i2v", "inpaint"]) {
    for (const model of AI_MODEL_CATALOG[modKey]) {
      const repo = LOCAL_MODEL_REPOS[model.id];
      assert.ok(repo, `LOCAL_MODEL_REPOS must define ${model.id}`);
      assert.ok(Number.isFinite(model.diskGb) && model.diskGb >= 10, `${model.id} must declare numeric diskGb`);
      assert.match(model.diskLabel, /~\d+\s*GB\s+Disk/i, `${model.id} diskLabel must clearly state GB Disk`);
      const estGib = repo.estBytes / (1024 ** 3);
      assert.ok(Math.abs(estGib - model.diskGb) <= 2.0, `${model.id} diskGb (${model.diskGb}) must match estBytes (${estGib.toFixed(1)} GiB)`);
    }
  }
});

test("E2E Server + Headless Chromium: Prominent Dock Battlemap Card, Tile Library Modal, Categories, Sorting, Edit & Online Discovery", async () => {
  const puppeteer = (await import("puppeteer")).default;
  const { detectChromiumBinary } = await import("../src/server/ssr-browser-detect.mjs");
  const port = 4412;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ttb-bm-e2e-"));
  const bmDir = path.join(tmpDir, "battlemaps");

  const proc = spawn(process.execPath, ["server.mjs"], {
    env: {
      ...process.env,
      PORT: String(port),
      TT_BEAMER_SSR_ENABLE: "0",
      TT_BEAMER_BATTLEMAPS_DIR: bmDir,
      TT_BEAMER_PLATFORM_STATE_PATH: path.join(tmpDir, "platform-state.json"),
      TT_BEAMER_LIVE_LOG_PATH: path.join(tmpDir, "live.jsonl"),
      TT_BEAMER_ACTIVE_BOARD_PATH: path.join(tmpDir, "active-board.json"),
      TT_BEAMER_BOARDS_DIR: path.join(tmpDir, "boards"),
    },
    stdio: "ignore",
  });

  const wait = ms => new Promise(r => setTimeout(r, ms));
  let browser = null;

  try {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/boards`);
        if (r.ok) break;
      } catch {}
      await wait(120);
    }

    // Upload 4 maps including very long names to verify ZERO right-sidebar horizontal clipping + UVTT grid badge
    const up1 = await (await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/upload?filename=alpha-dungeon-crypt-of-the-endless-labyrinth-level-seven.png`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: makeMinimalPng(1200, 800),
    })).json();
    assert.equal(up1.ok, true);

    const uvttPayload = JSON.stringify({
      format: 0.3,
      resolution: { map_size: { x: 24, y: 16 }, pixels_per_grid: 70 },
      image: makeMinimalPng(1680, 1120).toString("base64"),
    });
    const up2 = await (await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/upload?filename=zeta-harbor-tavern.dd2vtt`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from(uvttPayload, "utf8"),
    })).json();
    assert.equal(up2.ok, true);
    assert.equal(up2.item.settings.gridCols, 24);
    assert.equal(up2.item.settings.gridRows, 16);

    for (const extraName of ["beta-forest-crossing-night-rain-extremely-long-map-title.png", "gamma-ruined-citadel-courtyard-highres.png"]) {
      const r = await (await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/upload?filename=${extraName}`, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: makeMinimalPng(1000, 1000),
      })).json();
      assert.equal(r.ok, true);
    }

    // Switch live board to wargame
    await fetch(`http://127.0.0.1:${port}/api/live/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mutationType: "context-update", payload: { selectedBoard: "wargame", selectedLayout: "wargame" } }),
    });

    const detected = await detectChromiumBinary();
    browser = await puppeteer.launch({
      headless: true,
      ...(detected?.path ? { executablePath: detected.path } : {}),
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 920 });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });

    await page.evaluateOnNewDocument(() => {
      try { window.localStorage.setItem("tt-beamer.last-board-id.v1", "wargame"); } catch {}
    });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle2" });
    await wait(700);

    // 1. Prominent Battlemap Card sits ABOVE tools, only Battlemap Library button (NO +Upload/Online), compact tiles, ZERO sidebar clipping!
    const dockOrder = await page.evaluate(() => {
      const card = document.getElementById("platform-battlemap-card");
      const tools = document.getElementById("platform-primary-tool-grid");
      const dock = document.getElementById("dashboard-modular-tools-dock");
      const panel = document.getElementById("control-panel");
      const libBtn = document.getElementById("platform-battlemap-library-btn");
      const uploadBtn = document.getElementById("platform-battlemap-upload-btn");
      const onlineBtn = document.getElementById("platform-battlemap-online-btn");
      const quickTiles = Array.from(document.querySelectorAll("#platform-battlemap-card .platform-bm-quick-tile"));
      if (!card || !tools || !dock || !panel) return { error: "missing elements" };
      const cardRect = card.getBoundingClientRect();
      const toolsRect = tools.getBoundingClientRect();
      const maxTileH = Math.max(0, ...quickTiles.map(t => t.getBoundingClientRect().height));
      return {
        cardAboveTools: cardRect.top < toolsRect.top,
        hasLibBtn: Boolean(libBtn),
        hasUploadBtn: Boolean(uploadBtn),
        hasOnlineBtn: Boolean(onlineBtn),
        quickTiles: quickTiles.length,
        tilesCompact: maxTileH > 0 && maxTileH <= 42,
        dockNoHorizontalOverflow: dock.scrollWidth <= dock.clientWidth + 1,
        sidebarNoHorizontalOverflow: panel.scrollWidth <= panel.clientWidth + 2,
      };
    });
    assert.deepEqual(dockOrder, {
      cardAboveTools: true,
      hasLibBtn: true,
      hasUploadBtn: false,
      hasOnlineBtn: false,
      quickTiles: 4,
      tilesCompact: true,
      dockNoHorizontalOverflow: true,
      sidebarNoHorizontalOverflow: true,
    }, `Battlemap Card must be compact, above tools, without +Upload/Online buttons or sidebar clipping: ${JSON.stringify(dockOrder)}`);

    // 2. Open Tile Library Modal -> verify edge-to-edge stretched tile images, non-overlapping search icon, UVTT badge, sorting, favorite & category filter
    await page.click("#platform-battlemap-library-btn");
    await wait(300);

    const modalLocal = await page.evaluate(() => {
      const modal = document.getElementById("battlemap-library-modal");
      const tiles = Array.from(document.querySelectorAll("#bm-local-grid-host .bm-tile"));
      const firstThumbBtn = document.querySelector("#bm-local-grid-host .bm-tile-thumb");
      const firstThumbWrap = document.querySelector("#bm-local-grid-host .bm-tile-thumb-wrap");
      const firstImg = document.querySelector("#bm-local-grid-host .bm-tile-thumb img");
      const searchIn = document.getElementById("bm-local-search");
      const searchIcon = document.querySelector(".bm-search-wrap .bm-inline-icon");
      const thumbStyle = firstThumbBtn ? getComputedStyle(firstThumbBtn) : null;
      const searchStyle = searchIn ? getComputedStyle(searchIn) : null;
      const wrapRect = firstThumbWrap?.getBoundingClientRect();
      const imgRect = firstImg?.getBoundingClientRect();
      const inRect = searchIn?.getBoundingClientRect();
      const iconRect = searchIcon?.getBoundingClientRect();
      const padLeft = searchStyle ? parseFloat(searchStyle.paddingLeft) : 0;
      return {
        open: Boolean(modal && !modal.hidden),
        tileCount: tiles.length,
        hasUvttBadge: tiles.some(t => t.textContent.includes("24×16")),
        thumbNoPillPadding: thumbStyle?.paddingLeft === "0px" && thumbStyle?.borderRadius === "0px",
        imgFillsTile: Boolean(wrapRect && imgRect && Math.abs(imgRect.width - wrapRect.width) <= 2 && Math.abs(imgRect.height - wrapRect.height) <= 2),
        searchNoOverlap: Boolean(inRect && iconRect && (inRect.left + padLeft) >= iconRect.right + 4),
      };
    });
    assert.deepEqual(modalLocal, {
      open: true,
      tileCount: 4,
      hasUvttBadge: true,
      thumbNoPillPadding: true,
      imgFillsTile: true,
      searchNoOverlap: true,
    }, `Tile image stretch & search icon clearance failed: ${JSON.stringify(modalLocal)}`);

    // Verify Light Mode (White Mode) hover states stay clearly visible (never white-on-white!)
    await page.evaluate(() => {
      document.body.classList.remove("dir-obsidian-dark");
      document.body.classList.add("dir-obsidian-light");
    });
    await wait(120);
    await page.hover("#bm-modal-upload-btn");
    await wait(80);
    const lightPrimaryHover = await page.evaluate(() => {
      const btn = document.getElementById("bm-modal-upload-btn");
      const cs = getComputedStyle(btn);
      return { bg: cs.backgroundColor, color: cs.color };
    });
    assert.notEqual(lightPrimaryHover.bg, "rgb(255, 255, 255)", `Light-mode primary button hover must not turn white: ${JSON.stringify(lightPrimaryHover)}`);
    assert.notEqual(lightPrimaryHover.bg, "rgb(238, 240, 243)", `Light-mode primary button hover must not turn pale grey with white text: ${JSON.stringify(lightPrimaryHover)}`);
    assert.notEqual(lightPrimaryHover.bg, lightPrimaryHover.color);

    await page.hover("#bm-tab-local");
    await wait(80);
    const lightTabHover = await page.evaluate(() => {
      const btn = document.getElementById("bm-tab-local");
      const cs = getComputedStyle(btn);
      return { bg: cs.backgroundColor, color: cs.color };
    });
    assert.notEqual(lightTabHover.bg, "rgb(238, 240, 243)", `Light-mode active tab hover must stay accent-colored: ${JSON.stringify(lightTabHover)}`);

    // Sort Name Z-A vs A-Z
    await page.select("#bm-local-sort", "name-desc");
    await wait(100);
    const firstDesc = await page.evaluate(() => document.querySelector("#bm-local-grid-host .bm-tile-title")?.textContent || "");
    await page.select("#bm-local-sort", "name-asc");
    await wait(100);
    const firstAsc = await page.evaluate(() => document.querySelector("#bm-local-grid-host .bm-tile-title")?.textContent || "");
    assert.ok(firstDesc.toLowerCase().includes("zeta"), `Expected zeta first in Z-A sort, got ${firstDesc}`);
    assert.ok(firstAsc.toLowerCase().includes("alpha"), `Expected alpha first in A-Z sort, got ${firstAsc}`);

    // Dedicated Edit Popup Modal (NOT inline sheet!): clicking pencil opens #bm-edit-modal-backdrop on top of library
    await page.click('#bm-local-grid-host .bm-tile:first-child button[aria-label^="Edit "]');
    await wait(200);
    const editPopupState = await page.evaluate(() => ({
      hasPopup: Boolean(document.getElementById("bm-edit-modal-backdrop") && document.getElementById("bm-edit-modal")),
      hasInlineSheet: Boolean(document.getElementById("bm-edit-sheet")),
      titleVal: document.getElementById("bm-edit-title")?.value || "",
    }));
    assert.equal(editPopupState.hasPopup, true, "Pencil button must open a dedicated Edit Popup modal");
    assert.equal(editPopupState.hasInlineSheet, false, "Inline edit sheet must be replaced by dedicated popup");
    // Save edited title & favorite via popup -> closes popup while keeping Library open + shows dismissible notice banner!
    await page.$eval("#bm-edit-title", el => { el.value = "Alpha Edited Crypt"; });
    await page.click("#bm-edit-favorite");
    await page.click("#bm-edit-save-btn");
    await wait(300);
    const afterEditPopup = await page.evaluate(() => {
      const tile = document.querySelector("#bm-local-grid-host .bm-tile");
      const tileRect = tile?.getBoundingClientRect();
      const btns = Array.from(tile?.querySelectorAll(".bm-tile-footer button") || []);
      const allButtonsInsideTile = Boolean(tileRect && btns.length >= 4 && btns.every(b => {
        const br = b.getBoundingClientRect();
        return br.left >= tileRect.left - 1 && br.right <= tileRect.right + 1;
      }));
      return {
        popupClosed: !document.getElementById("bm-edit-modal-backdrop"),
        libraryStillOpen: Boolean(document.getElementById("battlemap-library-modal") && !document.getElementById("battlemap-library-modal").hidden),
        updatedTitlePresent: Array.from(document.querySelectorAll("#bm-local-grid-host .bm-tile-title")).some(el => el.textContent === "Alpha Edited Crypt"),
        hasDismissibleBanner: Boolean(document.getElementById("bm-library-notice-banner") && document.getElementById("bm-banner-dismiss-btn")),
        allButtonsInsideTile,
      };
    });
    assert.deepEqual(afterEditPopup, {
      popupClosed: true,
      libraryStillOpen: true,
      updatedTitlePresent: true,
      hasDismissibleBanner: true,
      allButtonsInsideTile: true,
    });
    // Dismiss notice banner via right-aligned × button!
    await page.click("#bm-banner-dismiss-btn");
    await wait(120);
    const bannerGoneAfterX = await page.evaluate(() => !document.getElementById("bm-library-notice-banner"));
    assert.equal(bannerGoneAfterX, true, "Clicking × on the Library notice banner must dismiss it");

    // Filter by Favorites (now 1 favorited via Edit Popup!)
    await page.click('button[data-category-id="favorites"]');
    await wait(200);
    const favCount = await page.evaluate(() => document.querySelectorAll("#bm-local-grid-host .bm-tile").length);
    assert.equal(favCount, 1, "Favorites category filter must show exactly 1 favorited battlemap");

    // Project directly from Tile -> modal closes and battlemap becomes active (NO AI Edit button on Dashboard!)
    await page.click("#bm-local-grid-host .bm-tile:first-child .bm-tile-proj-btn");
    await wait(350);
    const afterProject = await page.evaluate(() => ({
      modalHidden: Boolean(document.getElementById("battlemap-library-modal")?.hidden),
      cardActive: Boolean(document.getElementById("platform-battlemap-card")?.classList.contains("is-active")),
      hasDashboardAiEditBtn: Boolean(document.getElementById("platform-battlemap-edit-ai-btn")),
    }));
    assert.deepEqual(afterProject, { modalHidden: true, cardActive: true, hasDashboardAiEditBtn: false });

    // 3. Open Discover Online tab inside Library Modal -> verify notice cleared on reopen, ONLY battlemap sources & no Dyson Sci-Fi/Modern!
    await page.click("#platform-battlemap-library-btn");
    await wait(200);
    const noticeClearedOnReopen = await page.evaluate(() => !document.getElementById("bm-library-notice-banner"));
    assert.equal(noticeClearedOnReopen, true, "Library notice banner must stay cleared when closing and reopening the Library");
    await page.click("#bm-tab-online");
    await wait(450);
    const onlineCheck = await page.evaluate(() => {
      const sourceIds = Array.from(document.querySelectorAll(".bm-source-card-btn")).map(b => b.dataset.sourceId);
      const subLabels = Array.from(document.querySelectorAll(".bm-sub-chip")).map(b => b.textContent);
      const mediaBtns = Array.from(document.querySelectorAll("#bm-online-media-filter .bm-seg-btn")).map(b => b.textContent);
      const portals = Array.from(document.querySelectorAll(".bm-portal-card")).map(a => a.textContent);
      const hasUrlBtn = Boolean(document.getElementById("bm-toggle-url-import"));
      const hasCatalogBtn = Boolean(document.getElementById("bm-toggle-add-catalog"));
      return { sourceIds, subLabels, mediaBtns, portalCount: portals.length, hasUrlBtn, hasCatalogBtn };
    });
    assert.deepEqual(onlineCheck.sourceIds, ["dysonlogos", "dicegrimorium", "reddit"]);
    assert.deepEqual(onlineCheck.mediaBtns, ["All", "Images", "Video"]);
    assert.ok(!onlineCheck.subLabels.includes("Sci-Fi") && !onlineCheck.subLabels.includes("Modern"));
    assert.equal(onlineCheck.portalCount, 4);
    assert.equal(onlineCheck.hasUrlBtn, true);
    assert.equal(onlineCheck.hasCatalogBtn, true);

    // Filter Discover Online to Video on Dyson Logos -> shows clean empty state with switch-to-Reddit-Videos CTA + removable active filter pill!
    await page.click('#bm-online-media-filter button[data-online-media-type="video"]');
    await wait(250);
    const videoFilterCheck = await page.evaluate(() => ({
      activeVideoBtn: document.querySelector('#bm-online-media-filter button[data-online-media-type="video"]')?.classList.contains("is-active"),
      hasRedditSwitchCta: document.body.textContent.includes("Browse Reddit Animated Videos"),
      hasRemovableMediaPill: Boolean(document.querySelector('#bm-online-active-filters button[data-remove-filter="mediaType"]')),
      hasConfusingAmpProject: document.getElementById("battlemap-library-modal")?.textContent?.includes("& Project") || false,
    }));
    assert.deepEqual(videoFilterCheck, {
      activeVideoBtn: true,
      hasRedditSwitchCta: true,
      hasRemovableMediaPill: true,
      hasConfusingAmpProject: false,
    });

    // Clicking the removable active filter pill must remove the Media: Video filter cleanly!
    await page.click('#bm-online-active-filters button[data-remove-filter="mediaType"]');
    await wait(250);
    const afterRemoveMediaFilter = await page.evaluate(() => ({
      allActive: document.querySelector('#bm-online-media-filter button[data-online-media-type="all"]')?.classList.contains("is-active"),
      mediaPillGone: !document.querySelector('#bm-online-active-filters button[data-remove-filter="mediaType"]'),
    }));
    assert.deepEqual(afterRemoveMediaFilter, { allActive: true, mediaPillGone: true });

    // Check SSRF guard on online video hover preview proxy rejects loopback/private URLs
    const ssrfProxyResp = await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/sources/preview-video?url=${encodeURIComponent("http://127.0.0.1:8080/evil.mp4")}`);
    assert.equal(ssrfProxyResp.status, 400, "Video preview proxy must reject private/loopback URLs via SSRF guard");

    // Upload a tiny real playable WebM battlemap into local library, switch to My Library, and verify:
    //   1) Hovering the video tile mounts and decodes <video class="bm-tile-hover-video"> and mouseleave removes it
    //   2) Scroll position on .bm-modal-body is preserved across re-renders (e.g. toggling favorite / downloading)
    const webmBuf = makeMinimalWebm(tmpDir);
    const vidUpResp = await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/upload?filename=hover-loop-test.webm`, {
      method: "POST",
      headers: { "Content-Type": "video/webm", "X-Battlemap-Filename": "hover-loop-test.webm" },
      body: webmBuf,
    });
    assert.equal(vidUpResp.status, 201, "Uploading local WebM battlemap must succeed");
    await page.evaluate(() => window.TT_BEAMER_PLATFORM_CONTROLS?.refreshBattlemapLibrary?.({ silent: false }));
    await page.click("#bm-tab-local");
    await wait(250);
    await page.click('button[data-category-id="all"]');
    await wait(250);
    const hoverVideoCheck = await page.evaluate(async () => {
      const vidThumb = document.querySelector('#bm-local-grid-host .bm-tile[data-battlemap-name*="hover-loop-test"] .bm-tile-thumb');
      if (!vidThumb) return { found: false };
      vidThumb.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await new Promise(r => setTimeout(r, 350));
      const vid = vidThumb.querySelector("video.bm-tile-hover-video");
      const mountedOnHover = Boolean(vid && vid.src.includes("hover-loop-test") && vid.src.endsWith(".webm"));
      const decodedFrame = Boolean(vid && vid.readyState >= 2);
      vidThumb.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      const removedOnLeave = !vidThumb.querySelector("video.bm-tile-hover-video");
      return { found: true, mountedOnHover, decodedFrame, removedOnLeave };
    });
    assert.deepEqual(hoverVideoCheck, { found: true, mountedOnHover: true, decodedFrame: true, removedOnLeave: true },
      `Hovering local video tile must mount, decode, and unmount hover preview <video>: ${JSON.stringify(hoverVideoCheck)}`);

    // Verify scrollbar position is preserved when clicking Favorite / Download (same-tab re-render!)
    const scrollPreserved = await page.evaluate(async () => {
      const st = document.createElement("style");
      st.id = "ttb-test-scroll-style";
      st.textContent = "#battlemap-library-modal .bm-modal-body { max-height: 220px !important; overflow-y: auto !important; }";
      document.head.append(st);
      const body = document.querySelector("#battlemap-library-modal .bm-modal-body");
      if (!body) { st.remove(); return { ok: false, before: 0, after: 0 }; }
      body.scrollTop = 120;
      const before = body.scrollTop;
      const favBtn = body.querySelector(".bm-tile-fav");
      favBtn?.click();
      await new Promise(r => setTimeout(r, 350));
      const newBody = document.querySelector("#battlemap-library-modal .bm-modal-body");
      const after = newBody?.scrollTop ?? -1;
      st.remove();
      return { ok: before >= 60 && Math.abs(after - before) <= 10, before, after };
    });
    assert.equal(scrollPreserved.ok, true, `Scrollbar position must NOT reset to 0 on re-render: ${JSON.stringify(scrollPreserved)}`);
    // Close library modal and verify:
    //   - Spacebar while a Dashboard switch/button has focus MUST NOT toggle camera effects!
    //   - Settings -> AI exposes all 3 structured AI modules with opt-in switches OFF by default!
    await page.click("#bm-modal-close-btn");
    await wait(150);

    // Focus camera-automation-switch and press REAL Chromium Spacebar (trusted keyboard event) -> MUST NOT click/toggle it!
    await page.evaluate(() => {
      const camBtn = document.getElementById("camera-automation-switch");
      window.__ttbSpaceCamClicked = false;
      if (camBtn) {
        window.__ttbCamPrev = { disabled: camBtn.disabled, hidden: camBtn.hidden };
        camBtn.hidden = false;
        camBtn.disabled = false;
        window.__ttbCamOnClick = () => { window.__ttbSpaceCamClicked = true; };
        camBtn.addEventListener("click", window.__ttbCamOnClick);
        camBtn.focus();
      }
    });
    await page.keyboard.press("Space");
    await wait(120);
    // Verify /api/platform/ai/hardware & /api/platform/ai/models/status return structured reports (0 weights auto-downloaded!)
    const hwResp = await (await fetch(`http://127.0.0.1:${port}/api/platform/ai/hardware`)).json();
    assert.equal(hwResp.ok, true);
    assert.equal(typeof hwResp.hardware.gpuDetected, "boolean");
    assert.ok(hwResp.hardware.modules?.i2v && hwResp.hardware.modules?.inpaint);

    const modStatusResp = await (await fetch(`http://127.0.0.1:${port}/api/platform/ai/models/status`)).json();
    assert.equal(modStatusResp.ok, true);
    assert.equal(modStatusResp.status.installing, false);
    assert.equal(modStatusResp.status.models["wan22-ti2v-5b"]?.installed, false, "Local AI weights must NEVER be pre-downloaded automatically");

    // Verify guided local model setup dialog opens with 3-step stepper & properly hides gated token field for non-gated models
    const dialogCheck = await page.evaluate(() => {
      window.TT_BEAMER_AI_STUDIO_SETTINGS?.openLocalModelInstallDialog?.("wan22-ti2v-5b");
      const dlg = document.getElementById("ai-local-model-install-dialog");
      const steps = Array.from(document.querySelectorAll("#ai-local-install-steps li")).map(li => li.textContent.trim());
      const tokenDisplay = getComputedStyle(document.getElementById("ai-local-install-token-wrap")).display;
      const abortDisplay = getComputedStyle(document.getElementById("ai-local-install-abort")).display;
      const voiceStepsCount = document.querySelectorAll("#xeno-voice-install-steps li").length;
      if (dlg?.open) dlg.close();
      return { stepsCount: steps.length, tokenHidden: tokenDisplay === "none", abortHidden: abortDisplay === "none", voiceStepsCount };
    });
    assert.deepEqual(dialogCheck, { stepsCount: 3, tokenHidden: true, abortHidden: true, voiceStepsCount: 3 },
      `Guided local AI & Voice install popups must show 3-step stepper and properly hide hidden fields: ${JSON.stringify(dialogCheck)}`);

    const spaceAndAiCheck = await page.evaluate(async () => {
      const camBtn = document.getElementById("camera-automation-switch");
      if (camBtn && window.__ttbCamOnClick) {
        camBtn.removeEventListener("click", window.__ttbCamOnClick);
        camBtn.disabled = Boolean(window.__ttbCamPrev?.disabled);
        camBtn.hidden = Boolean(window.__ttbCamPrev?.hidden);
      }
      await window.TT_BEAMER_AI_STUDIO_SETTINGS?.refreshAiHardware?.();
      await window.TT_BEAMER_AI_STUDIO_SETTINGS?.refreshVisionSettings?.();
      const hwRep = window.TT_BEAMER_AI_STUDIO_SETTINGS?.getHardwareReport?.();
      const aiModuleIds = Array.from(document.querySelectorAll("#ai-module-tabs button[data-ai-module]")).map(b => b.dataset.aiModule);
      window.TT_BEAMER_AI_STUDIO_SETTINGS?.setActiveAiModule?.("vision");
      const visionSelectVal = document.getElementById("ai-vision-model-select")?.value || "";
      const visionCardCount = document.querySelectorAll("#ai-vision-model-list .ai-model-card").length;
      window.TT_BEAMER_AI_STUDIO_SETTINGS?.setActiveAiModule?.("i2v");
      const i2vEl = document.getElementById("ai-i2v-enable-toggle");
      const i2vOptInDefault = i2vEl?.checked;
      const i2vDisabledMatchesHw = Boolean(i2vEl?.disabled) === !Boolean(hwRep?.modules?.i2v?.compatible);
      window.TT_BEAMER_AI_STUDIO_SETTINGS?.setActiveAiModule?.("inpaint");
      const inpEl = document.getElementById("ai-inpaint-enable-toggle");
      const inpaintOptInDefault = inpEl?.checked;
      const inpaintDisabledMatchesHw = Boolean(inpEl?.disabled) === !Boolean(hwRep?.modules?.inpaint?.compatible);
      return {
        spaceToggledCamera: Boolean(window.__ttbSpaceCamClicked),
        aiModuleIds,
        visionSelectVal,
        visionCardCount,
        i2vOptInDefault,
        inpaintOptInDefault,
        i2vDisabledMatchesHw,
        inpaintDisabledMatchesHw,
      };
    });
    assert.deepEqual(spaceAndAiCheck, {
      spaceToggledCamera: false,
      aiModuleIds: ["xeno", "vision", "i2v", "inpaint"],
      visionSelectVal: "auto",
      visionCardCount: spaceAndAiCheck.visionCardCount >= 1 ? spaceAndAiCheck.visionCardCount : -1,
      i2vOptInDefault: false,
      inpaintOptInDefault: false,
      i2vDisabledMatchesHw: true,
      inpaintDisabledMatchesHw: true,
    }, `Spacebar must never toggle Camera effects & Settings->AI must house all 4 AI modules (with Piece Recognition defaulting to auto): ${JSON.stringify(spaceAndAiCheck)}`);

    // 4. Verify live board switch flips Dashboard cleanly between Wargame / RPG and classic board (Tap action)
    await fetch(`http://127.0.0.1:${port}/api/live/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mutationType: "context-update", payload: { selectedBoard: "nemesis-board-a", selectedLayout: "nemesis-board-a" } }),
    });
    await wait(600);
    const classicState = await page.evaluate(() => {
      const quick = document.getElementById("quick-mode-panel");
      const dock = document.getElementById("dashboard-modular-tools-dock");
      return {
        board: document.getElementById("board-select")?.value,
        quickVisible: Boolean(quick && getComputedStyle(quick).display !== "none"),
        dockHidden: Boolean(!dock || dock.hidden || getComputedStyle(dock).display === "none"),
      };
    });
    assert.deepEqual(classicState, { board: "nemesis-board-a", quickVisible: true, dockHidden: true });

    // Classic Board Game Fullscreen (Desktop & Mobile): Fullscreen button must be visible on Nemesis too,
    // expand stage to fullscreen with Tap-Action quick dock, and exit cleanly via Done!
    const classicFsBefore = await page.evaluate(() => {
      const btn = document.getElementById("platform-stage-fullscreen-btn");
      return Boolean(btn && getComputedStyle(btn).display !== "none");
    });
    assert.equal(classicFsBefore, true, "Normal board games (e.g. Nemesis) must also expose the Fullscreen button");
    await page.click("#platform-stage-fullscreen-btn");
    await wait(250);
    const classicFsOpen = await page.evaluate(() => ({
      fsBody: document.body.classList.contains("platform-mobile-fullscreen-stage"),
      classicBody: document.body.classList.contains("platform-fs-classic-board"),
      hasTopBar: Boolean(document.getElementById("platform-fs-top-bar")),
      hasClassicDock: Boolean(document.querySelector("#platform-fs-dock.is-classic")),
      modeChips: Array.from(document.querySelectorAll('#platform-fs-dock button[data-fs-quick-mode]')).map(b => b.dataset.fsQuickMode),
      animChipCount: document.querySelectorAll('#platform-fs-dock button[data-fs-quick-anim]').length,
    }));
    assert.deepEqual(classicFsOpen.modeChips, ["toggle", "clear", "off"]);
    assert.equal(classicFsOpen.fsBody, true);
    assert.equal(classicFsOpen.classicBody, true);
    assert.equal(classicFsOpen.hasTopBar, true);
    assert.equal(classicFsOpen.hasClassicDock, true);
    assert.ok(classicFsOpen.animChipCount >= 2, `Classic board fullscreen dock must mirror Nemesis quick animations, got ${classicFsOpen.animChipCount}`);
    // Clicking Clear mode chip inside fullscreen dock must switch classic quick mode cleanly
    await page.click('#platform-fs-dock button[data-fs-quick-mode="clear"]');
    await wait(120);
    const clearSynced = await page.evaluate(() => document.getElementById("quick-mode-clear")?.getAttribute("aria-selected"));
    assert.equal(clearSynced, "true", "Fullscreen classic dock Clear button must sync with Tap action Clear mode");
    await page.click('#platform-fs-dock button[data-fs-quick-mode="toggle"]');
    await wait(120);
    await page.click("#platform-fs-exit-btn");
    await wait(180);
    const classicFsClosed = await page.evaluate(() => !document.body.classList.contains("platform-mobile-fullscreen-stage"));
    assert.equal(classicFsClosed, true, "Clicking Done must exit classic board Fullscreen");

    await fetch(`http://127.0.0.1:${port}/api/live/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mutationType: "context-update", payload: { selectedBoard: "wargame", selectedLayout: "wargame" } }),
    });
    await wait(600);
    const wargameAgain = await page.evaluate(() => {
      const quick = document.getElementById("quick-mode-panel");
      const dock = document.getElementById("dashboard-modular-tools-dock");
      return {
        board: document.getElementById("board-select")?.value,
        quickVisible: Boolean(quick && getComputedStyle(quick).display !== "none"),
        dockVisible: Boolean(dock && !dock.hidden && getComputedStyle(dock).display !== "none"),
      };
    });
    assert.deepEqual(wargameAgain, { board: "wargame", quickVisible: false, dockVisible: true });

    // 5. Fresh cold-start page (empty localStorage) when server's active board is wargame -> lands straight on Wargame / RPG dock!
    const freshCtx = await browser.createBrowserContext();
    const freshPage = await freshCtx.newPage();
    await freshPage.setViewport({ width: 1440, height: 900 });
    await freshPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle2" });
    await wait(800);
    const coldBootWargame = await freshPage.evaluate(() => {
      const quick = document.getElementById("quick-mode-panel");
      const dock = document.getElementById("dashboard-modular-tools-dock");
      return {
        board: document.getElementById("board-select")?.value,
        quickVisible: Boolean(quick && getComputedStyle(quick).display !== "none"),
        dockVisible: Boolean(dock && !dock.hidden && getComputedStyle(dock).display !== "none"),
        hasToolsCard: Boolean(document.getElementById("platform-tools-card")),
        hasSetupCard: Boolean(document.getElementById("platform-setup-card")),
        hasDeploymentDrawer: Boolean(document.getElementById("platform-deployment-drawer")),
      };
    });
    await freshCtx.close();
    assert.deepEqual(coldBootWargame, {
      board: "wargame",
      quickVisible: false,
      dockVisible: true,
      hasToolsCard: true,
      hasSetupCard: true,
      hasDeploymentDrawer: true,
    });

    // 6. Mobile Touch E2E (390x844 touch viewport): Freehand touch drag draws WITHOUT panning board,
    //    Larger toggle increases stage height, and Fullscreen Draw Mode expands board with floating touch dock!
    const mobileCtx = await browser.createBrowserContext();
    const mobilePage = await mobileCtx.newPage();
    await mobilePage.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await mobilePage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle2" });
    await wait(800);

    const mobileInitial = await mobilePage.evaluate(() => {
      const area = document.querySelector(".projection-area");
      const stage = document.getElementById("stage");
      return {
        areaH: Math.round(area?.getBoundingClientRect().height || 0),
        stageH: Math.round(stage?.getBoundingClientRect().height || 0),
        hasSizeBtn: Boolean(document.getElementById("platform-stage-size-btn")),
        hasFsBtn: Boolean(document.getElementById("platform-stage-fullscreen-btn")),
      };
    });
    assert.equal(mobileInitial.hasSizeBtn, true);
    assert.equal(mobileInitial.hasFsBtn, true);
    assert.ok(mobileInitial.areaH >= 250, `Mobile Wargame projection area must be >=250px tall by default, got ${mobileInitial.areaH}`);

    // Tap "Larger" -> stage grows substantially!
    await mobilePage.click("#platform-stage-size-btn");
    await wait(250);
    const mobileTallH = await mobilePage.evaluate(() => Math.round(document.querySelector(".projection-area")?.getBoundingClientRect().height || 0));
    assert.ok(mobileTallH > mobileInitial.areaH + 80, `Larger mobile board step must expand height significantly (${mobileInitial.areaH} -> ${mobileTallH})`);

    // Enter Fullscreen Draw Mode -> stage fills viewport + floating top bar & bottom touch dock appear!
    await mobilePage.click("#platform-stage-fullscreen-btn");
    await wait(250);
    const fsState = await mobilePage.evaluate(() => ({
      bodyFs: document.body.classList.contains("platform-mobile-fullscreen-stage"),
      areaH: Math.round(document.querySelector(".projection-area")?.getBoundingClientRect().height || 0),
      hasTopBar: Boolean(document.getElementById("platform-fs-top-bar")),
      hasDock: Boolean(document.getElementById("platform-fs-dock")),
    }));
    assert.deepEqual({ bodyFs: fsState.bodyFs, hasTopBar: fsState.hasTopBar, hasDock: fsState.hasDock }, { bodyFs: true, hasTopBar: true, hasDock: true });
    assert.ok(fsState.areaH >= 800, `Fullscreen mode must fill viewport height (~844px), got ${fsState.areaH}`);

    // Select Freehand inside Fullscreen touch dock and perform a real touch drag on #stage ->
    // MUST create a freehand stroke AND MUST NOT pan the board or enter is-panning / is-touch-gesture!
    await mobilePage.click('#platform-fs-dock button[data-fs-tool-id="draw"]');
    await wait(200);
    const touchDragResult = await mobilePage.evaluate(async () => {
      const stage = document.getElementById("stage");
      const canvas = document.getElementById("fx-canvas") || document.getElementById("board-image");
      const rect = canvas.getBoundingClientRect();
      const beforeTransform = stage.style.transform || "";
      let sawPanning = false;
      let sawTouchGesture = false;

      const fire = (type, fx, fy) => {
        const ev = new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 7,
          pointerType: "touch",
          isPrimary: true,
          clientX: rect.left + rect.width * fx,
          clientY: rect.top + rect.height * fy,
          buttons: type === "pointerup" ? 0 : 1,
        });
        canvas.dispatchEvent(ev);
        if (stage.classList.contains("is-panning")) sawPanning = true;
        if (stage.classList.contains("is-touch-gesture")) sawTouchGesture = true;
      };

      fire("pointerdown", 0.22, 0.30);
      for (let i = 1; i <= 8; i++) {
        fire("pointermove", 0.22 + i * 0.06, 0.30 + Math.sin(i * 0.6) * 0.08);
      }
      fire("pointerup", 0.70, 0.36);
      await new Promise(r => setTimeout(r, 400));

      const afterTransform = stage.style.transform || "";
      const freehandCount = (window.TT_BEAMER_PLATFORM_OVERLAY?.getSnapshot?.()?.stamps || []).filter(s => s.kind === "freehand").length;
      return {
        transformUnchanged: beforeTransform === afterTransform,
        sawPanning,
        sawTouchGesture,
        freehandCount,
      };
    });
    assert.deepEqual(touchDragResult, {
      transformUnchanged: true,
      sawPanning: false,
      sawTouchGesture: false,
      freehandCount: 1,
    }, `Touch Freehand stroke must draw cleanly WITHOUT panning the board or freezing draw loop: ${JSON.stringify(touchDragResult)}`);

    // Exit Fullscreen cleanly
    await mobilePage.click("#platform-fs-exit-btn");
    await wait(200);
    const fsExited = await mobilePage.evaluate(() => !document.body.classList.contains("platform-mobile-fullscreen-stage"));
    assert.equal(fsExited, true);
    await mobileCtx.close();

    // 7. Battlemap Versions & Inpaint Editor E2E (Rectangle + Brush mask selection, Version management & simplified AI wizard!)
    const libListNow = await (await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps`)).json();
    const baseMap = libListNow.items.find(i => i.mediaType === "image") || libListNow.items[0];
    assert.ok(baseMap && baseMap.mediaType === "image", "Must have an uploaded image battlemap to test versioning & inpaint");
    const verDataUrl = await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 480;
      c.height = 300;
      const g = c.getContext("2d");
      g.fillStyle = "#2b303b";
      g.fillRect(0, 0, 480, 300);
      g.fillStyle = "#4b5563";
      g.fillRect(60, 40, 360, 220);
      return c.toDataURL("image/png");
    });
    const createVerRes = await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/versions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        parentId: baseMap.id,
        imageDataUrl: verDataUrl,
        versionLabel: "After Fireball",
        editPrompt: "Scorched crater in courtyard",
        editTool: "brush",
      }),
    });
    assert.equal(createVerRes.status, 201, "POST /api/platform/battlemaps/versions must save new version");
    const createdVerJson = await createVerRes.json();
    assert.equal(createdVerJson.item.parentId, baseMap.id);
    assert.equal(createdVerJson.item.versionNumber, 2);
    assert.equal(createdVerJson.versions.length, 2);

    // PATCH rename version
    const patchVerRes = await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/versions`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: createdVerJson.item.id, versionLabel: "Scorched Courtyard" }),
    });
    assert.equal(patchVerRes.status, 200);
    const patchedVer = await patchVerRes.json();
    assert.equal(patchedVer.item.versionLabel, "Scorched Courtyard");

    // Inpaint endpoint rejects missing prompt or missing mask cleanly & returns needsSetup when local AI isn't installed yet
    const inpaintNoModel = await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/inpaint`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mapId: baseMap.id,
        maskDataUrl: verDataUrl,
        prompt: "Burning wagon",
        editTool: "rect",
      }),
    });
    assert.equal(inpaintNoModel.status, 409);
    const inpaintNoModelJson = await inpaintNoModel.json();
    assert.equal(inpaintNoModelJson.needsSetup, true);

    // Text-to-Battlemap generate endpoint rejects missing prompt (400) & returns needsSetup (409) when no AI model installed
    const genEmptyRes = await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "" }),
    });
    assert.equal(genEmptyRes.status, 400);
    const genNoModelRes = await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Sunlit forest clearing with stone ruins", aspectRatio: "16:9" }),
    });
    assert.equal(genNoModelRes.status, 409);
    const genNoModelJson = await genNoModelRes.json();
    assert.equal(genNoModelJson.needsSetup, true);

    // Open Battlemap Editor in browser on the 640x400 version -> test Rectangle & Brush mask drawing + Versions list inside editor!
    await page.evaluate(async (id) => {
      window.TT_BEAMER_BATTLEMAP_EDITOR?.open?.(id);
    }, createdVerJson.item.id);
    await page.waitForSelector("#bm-inpaint-canvas", { timeout: 6000 });
    await page.waitForFunction(() => {
      const c = document.getElementById("bm-inpaint-canvas");
      return c && c.width >= 300 && c.getBoundingClientRect().width >= 200;
    }, { timeout: 6000 });
    await page.click("#bm-inpaint-tool-rect");
    await wait(80);
    const edBox = await page.$eval("#bm-inpaint-canvas", el => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    await page.mouse.move(edBox.x + edBox.w * 0.2, edBox.y + edBox.h * 0.2);
    await page.mouse.down();
    await page.mouse.move(edBox.x + edBox.w * 0.45, edBox.y + edBox.h * 0.45, { steps: 5 });
    await page.mouse.up();
    await page.click("#bm-inpaint-tool-brush");
    await page.waitForSelector("#bm-inpaint-brush-size");
    const edCheck = await page.evaluate(() => ({
      hasRectBtn: Boolean(document.getElementById("bm-inpaint-tool-rect")),
      hasBrushBtn: Boolean(document.getElementById("bm-inpaint-tool-brush")),
      hasSizeSlider: Boolean(document.getElementById("bm-inpaint-brush-size")),
      maskBadge: document.getElementById("bm-inpaint-mask-status")?.textContent || "",
      versionRows: document.querySelectorAll("#bm-editor-versions-list .bm-version-row").length,
      versionTexts: Array.from(document.querySelectorAll("#bm-editor-versions-list .bm-version-label-btn")).map(e => e.textContent),
      speedButtons: Array.from(document.querySelectorAll("[data-inpaint-speed]")).map(e => e.dataset.inpaintSpeed),
      speedLabels: Array.from(document.querySelectorAll("[data-inpaint-speed]")).map(e => e.textContent.trim()),
      hasModelSelect: Boolean(document.getElementById("bm-inpaint-model-select")),
      hasAiSettingsLink: Boolean(document.getElementById("bm-inpaint-ai-settings-link")),
      genDisabledWhenNoModel: document.getElementById("bm-inpaint-generate-btn")?.disabled === true,
      genDisabledTitle: document.getElementById("bm-inpaint-generate-btn")?.title || "",
      promptDisabledWhenNoModel: document.getElementById("bm-inpaint-prompt")?.disabled === true,
      hasQuantPill: Boolean(document.getElementById("bm-inpaint-quant-pill")),
      hasPanBtn: Boolean(document.getElementById("bm-inpaint-tool-pan")),
      zoomPctInitial: document.getElementById("bm-inpaint-zoom-reset")?.textContent?.trim() || "",
    }));
    assert.equal(edCheck.hasRectBtn, true);
    assert.equal(edCheck.hasBrushBtn, true);
    assert.equal(edCheck.hasSizeSlider, true);
    assert.equal(edCheck.hasPanBtn, true);
    assert.equal(edCheck.zoomPctInitial, "100%");
    assert.match(edCheck.maskBadge, /Area marked/i);
    assert.equal(edCheck.versionRows, 2);
    assert.ok(edCheck.versionTexts.includes("Scorched Courtyard"), `Expected renamed version in editor list, got ${JSON.stringify(edCheck.versionTexts)}`);
    assert.deepEqual(edCheck.speedButtons, ["turbo", "fast", "quality"]);
    assert.deepEqual(edCheck.speedLabels, ["Draft", "Balanced", "High Detail"]);
    assert.equal(edCheck.hasModelSelect, true);
    assert.equal(edCheck.hasAiSettingsLink, true);
    assert.equal(edCheck.genDisabledWhenNoModel, true, "AI Inpaint generate button must be greyed out when no model is installed");
    assert.match(edCheck.genDisabledTitle, /Settings|not set up|GPU|Hardware/i);
    assert.equal(edCheck.promptDisabledWhenNoModel, true, "AI Inpaint prompt must be greyed out when no model is installed");
    assert.equal(edCheck.hasQuantPill, true);

    // Test Dashboard-style Zoom (+ button & wheel) + Pan (Move tool drag) + clicking anywhere on a Version tile!
    await page.click("#bm-inpaint-zoom-in");
    await page.click("#bm-inpaint-zoom-in");
    await wait(60);
    const zoomedPct = await page.$eval("#bm-inpaint-zoom-reset", el => el.textContent.trim());
    assert.notEqual(zoomedPct, "100%", `Expected zoom > 100%, got ${zoomedPct}`);

    await page.click("#bm-inpaint-tool-pan");
    await wait(50);
    const stageBox = await page.$eval("#bm-editor-canvas-stage", el => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    await page.mouse.move(stageBox.x + stageBox.w * 0.5, stageBox.y + stageBox.h * 0.5);
    await page.mouse.down();
    await page.mouse.move(stageBox.x + stageBox.w * 0.5 + 80, stageBox.y + stageBox.h * 0.5 + 40, { steps: 4 });
    await page.mouse.up();
    await wait(50);
    const panTransform = await page.$eval("#bm-inpaint-canvas", el => el.style.transform || "");
    assert.match(panTransform, /translate3d\((?!0\.0px,\s*0\.0px)/, `Expected non-zero pan transform, got ${panTransform}`);

    // Click the Version tile container itself (v1 row, NOT the text button!) -> must switch selection AND keep zoom!
    const v1ClickRes = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll("#bm-editor-versions-list .bm-version-row"));
      const unselected = rows.find(r => !r.classList.contains("is-selected"));
      if (!unselected) return { switched: false };
      const targetId = unselected.dataset.versionId;
      // Dispatch click directly on the row container (outside label button & action buttons)
      unselected.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      const selectedNow = document.querySelector("#bm-editor-versions-list .bm-version-row.is-selected")?.dataset.versionId;
      const zoomAfter = document.getElementById("bm-inpaint-zoom-reset")?.textContent?.trim();
      return { switched: selectedNow === targetId, zoomAfter };
    });
    assert.equal(v1ClickRes.switched, true, "Clicking anywhere on a version tile must switch to that version");
    assert.equal(v1ClickRes.zoomAfter, zoomedPct, "Switching between versions of the same map must preserve zoom");

    await page.click("#bm-inpaint-zoom-reset");
    await wait(50);
    const resetPct = await page.$eval("#bm-inpaint-zoom-reset", el => el.textContent.trim());
    assert.equal(resetPct, "100%");
    await page.click("#bm-editor-close-btn");

    // Verify Settings -> AI quantization selector + live VRAM warning when selecting an option exceeding measured GPU VRAM!
    const quantUiCheck = await page.evaluate(async () => {
      // Simulate a 24 GB RTX 4090 hardware response to verify exact VRAM warnings deterministically on any test host
      const origFetch = window.fetch.bind(window);
      window.fetch = async (url, init) => {
        if (String(url).includes("/api/platform/ai/hardware")) {
          const mockHw = {
            ok: true,
            hardware: {
              gpuDetected: true,
              gpuName: "NVIDIA GeForce RTX 4090",
              vendor: "nvidia",
              backend: "cuda",
              vramTotalMb: 24564,
              vramTotalGb: 24.0,
              systemRamMb: 65536,
              systemRamGb: 64.0,
              modules: {
                i2v: { compatible: true, recommendedModelId: "wan21-flf2v-14b-fp8", models: [] },
                inpaint: {
                  compatible: true,
                  recommendedModelId: "qwen-image-edit-2511",
                  models: [
                    {
                      id: "qwen-image-edit-2511",
                      name: "Qwen-Image-Edit 2511 (Best Style & Context · Recommended)",
                      simpleLabel: "Qwen-Image-Edit 2511",
                      compatible: true,
                      minVramGb: 12,
                      diskLabel: "~18 GB",
                      vramLabel: "12+ GB GPU",
                      summary: "2026 state-of-the-art 20B vision-language editor.",
                      recommendedQuantization: "nf4",
                      quantizationOptions: [
                        { id: "auto", label: "Automatic (4-bit NF4 · ~18 GB)", shortLabel: "Auto (4-bit NF4)", resolvedId: "nf4", vramGb: 18, exceedsVram: false, severeOverflow: false, recommended: true, warning: "" },
                        { id: "nf4", label: "4-bit NF4 (Fastest · Low VRAM)", shortLabel: "4-bit NF4", vramGb: 18, exceedsVram: false, severeOverflow: false, recommended: true, warning: "" },
                        { id: "fp8", label: "8-bit FP8 (High Precision)", shortLabel: "8-bit FP8", vramGb: 28, exceedsVram: true, severeOverflow: false, recommended: false, warning: "Needs ~28 GB VRAM for full GPU speed (detected: 24.0 GB on NVIDIA GeForce RTX 4090)." },
                        { id: "bf16", label: "Full Precision BF16 (Unquantized)", shortLabel: "BF16 (Full)", vramGb: 56, exceedsVram: true, severeOverflow: true, recommended: false, warning: "Requires ~56 GB VRAM (detected: 24.0 GB on NVIDIA GeForce RTX 4090)." },
                      ],
                    },
                  ],
                },
              },
            },
          };
          return new Response(JSON.stringify(mockHw), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return origFetch(url, init);
      };
      try {
        window.TT_BEAMER_AI_STUDIO_SETTINGS?.setActiveAiModule?.("inpaint");
        await window.TT_BEAMER_AI_STUDIO_SETTINGS?.refreshAiHardware?.({ forceRefresh: true });
        const sel = document.getElementById("ai-inpaint-quantization");
        const autoWarn = document.getElementById("ai-inpaint-quant-vram-notice")?.dataset.vramWarning;
        // Switch to BF16 (56 GB > 24 GB) -> must display VRAM warning!
        sel.value = "bf16";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        const bf16Notice = document.getElementById("ai-inpaint-quant-vram-notice");
        const bf16Warn = bf16Notice?.dataset.vramWarning;
        const bf16Text = bf16Notice?.textContent || "";
        const fixBtn = bf16Notice?.querySelector(".ai-vram-fix-btn");
        // Click 1-click fix button -> must restore clean fit!
        fixBtn?.click();
        const fixedWarn = document.getElementById("ai-inpaint-quant-vram-notice")?.dataset.vramWarning;
        const hasSpeedSel = Boolean(document.getElementById("ai-inpaint-speed-mode"));
        const modelsDirectlyVisible = Boolean(document.getElementById("ai-inpaint-models-section")) && !document.getElementById("ai-inpaint-advanced");
        const topbarHiddenOnInpaint = document.getElementById("ai-page-topbar-status")?.hidden === true;
        window.TT_BEAMER_AI_STUDIO_SETTINGS?.setActiveAiModule?.("xeno");
        const topbarVisibleOnXeno = document.getElementById("ai-page-topbar-status")?.hidden === false;
        window.TT_BEAMER_AI_STUDIO_SETTINGS?.setActiveAiModule?.("inpaint");
        return {
          hasQuantSel: Boolean(sel),
          hasSpeedSel,
          modelsDirectlyVisible,
          topbarHiddenOnInpaint,
          topbarVisibleOnXeno,
          autoWarn,
          bf16Warn,
          bf16Text,
          hadFixBtn: Boolean(fixBtn),
          fixedWarn,
        };
      } finally {
        window.fetch = origFetch;
      }
    });
    assert.equal(quantUiCheck.hasQuantSel, true);
    assert.equal(quantUiCheck.hasSpeedSel, true);
    assert.equal(quantUiCheck.modelsDirectlyVisible, true, "AI Model cards must be directly visible in AI Settings (never collapsed)");
    assert.equal(quantUiCheck.topbarHiddenOnInpaint, true, "Xeno AI provider connection badge must be hidden on Battlemap AI tabs");
    assert.equal(quantUiCheck.topbarVisibleOnXeno, true, "Xeno AI provider connection badge must show on Nemesis AI Player tab");
    assert.equal(quantUiCheck.autoWarn, "false");
    assert.equal(quantUiCheck.bf16Warn, "true");
    assert.match(quantUiCheck.bf16Text, /Exceeds measured VRAM/i);
    assert.equal(quantUiCheck.hadFixBtn, true);
    assert.equal(quantUiCheck.fixedWarn, "false");

    // Verify per-card Installed / Not installed status, explicit Disk size badge, and direct per-card Install wizard button!
    const perCardWizardCheck = await page.evaluate(() => {
      const card = document.querySelector('#ai-module-panel-inpaint .ai-model-card[data-ai-model-id="qwen-image-edit-2511"]');
      const statusText = card?.querySelector('[data-ai-status-pill="qwen-image-edit-2511"]')?.textContent?.trim() || "";
      const diskText = card?.querySelector('[data-ai-disk-spec="qwen-image-edit-2511"]')?.textContent?.trim() || "";
      const installBtn = card?.querySelector('button[data-install-model-id="qwen-image-edit-2511"]');
      installBtn?.click();
      const dlg = document.getElementById("ai-local-model-install-dialog");
      const selVal = document.getElementById("ai-local-install-model-select")?.value || "";
      const checklistText = document.getElementById("ai-local-install-checklist")?.textContent || "";
      const open = Boolean(dlg?.open);
      if (dlg?.open) dlg.close();
      return { statusText, diskText, hasInstallBtn: Boolean(installBtn), open, selVal, checklistText };
    });
    assert.equal(perCardWizardCheck.statusText, "Not installed", "Model card must explicitly show Not installed when weights are absent");
    assert.match(perCardWizardCheck.diskText, /GB\s*Disk/i, "Model card must clearly show required disk space");
    assert.equal(perCardWizardCheck.hasInstallBtn, true, "Not-installed model card must have a direct Install button");
    assert.equal(perCardWizardCheck.open, true, "Clicking card Install button must open the guided Setup Wizard");
    assert.equal(perCardWizardCheck.selVal, "qwen-image-edit-2511", "Wizard must open pre-selected to the exact clicked model");
    assert.match(perCardWizardCheck.checklistText, /Required disk space/i, "Wizard checklist must display required disk space");

    // Verify beginner-friendly 3-step AI Setup Wizard (1. Ready -> 2. Installing -> 3. Done + separate ETA badge)
    await page.evaluate(() => window.TT_BEAMER_AI_STUDIO_SETTINGS?.openLocalModelInstallDialog?.("inpaint"));
    await wait(150);
    const wizardCheck = await page.evaluate(() => ({
      open: Boolean(document.getElementById("ai-local-model-install-dialog")?.open),
      steps: Array.from(document.querySelectorAll("#ai-local-install-steps li")).map(li => li.textContent.trim()),
      checks: document.querySelectorAll("#ai-local-install-checklist li").length,
      modelBoxVisible: document.getElementById("ai-local-install-model-box")?.hidden === false,
      hasModelSelect: Boolean(document.getElementById("ai-local-install-model-select")),
      hasEtaBadge: Boolean(document.getElementById("ai-local-install-eta")),
      hfTokenHref: document.getElementById("ai-local-install-hf-token-link")?.getAttribute("href") || "",
      hasDetailLine: Boolean(document.getElementById("ai-local-install-detail")),
    }));
    assert.equal(wizardCheck.open, true);
    assert.deepEqual(wizardCheck.steps, ["1. Ready", "2. Installing", "3. Done"]);
    assert.equal(wizardCheck.checks, 3);
    assert.equal(wizardCheck.modelBoxVisible, true);
    assert.equal(wizardCheck.hasModelSelect, true);
    assert.equal(wizardCheck.hasEtaBadge, true, "Install progress must have a dedicated ETA badge element");
    assert.match(wizardCheck.hfTokenHref, /^https:\/\/huggingface\.co\/settings\/tokens\/new/);
    assert.equal(wizardCheck.hasDetailLine, true);
    await page.evaluate(() => document.getElementById("ai-local-model-install-dialog")?.close?.());

    // Verify AI Animate API status & setup guard
    const animStatus = await (await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/animate/status`)).json();
    assert.equal(animStatus.ok, true);
    assert.equal(animStatus.job?.running, false);

    // Verify AI Animate button on Battlemap Library tiles:
    //   1) HIDDEN when Video Animator feature is disabled (default)
    //   2) SHOWN ONLY on static image tiles (never on video tiles) when enabled
    //   3) Opens centered Animate Battlemap with AI popup when a video model is installed!
    const animateUiCheck = await page.evaluate(async () => {
      const studio = window.TT_BEAMER_AI_STUDIO_SETTINGS;
      const origFetch = window.fetch.bind(window);
      // Close AI settings overlay and open Battlemap Library
      document.getElementById("ai-settings-back-btn")?.click();
      document.getElementById("platform-battlemap-library-btn")?.click();
      await new Promise(r => setTimeout(r, 150));

      studio.setPref("i2vEnabled", false);
      await new Promise(r => setTimeout(r, 80));
      const countWhenDisabled = document.querySelectorAll("#battlemap-library-modal button[data-animate-bm-id]").length;

      studio.setPref("i2vEnabled", true);
      await new Promise(r => setTimeout(r, 80));
      const btnsNoModel = Array.from(document.querySelectorAll("#battlemap-library-modal button[data-animate-bm-id]"));
      const countWhenEnabledNoModel = btnsNoModel.length;
      const allDisabledNoModel = btnsNoModel.length > 0 && btnsNoModel.every(b => b.disabled);
      // Uniform tile buttons: video tiles keep the exact same AI Animate slot, disabled with a clear tooltip!
      const videoTileAnimBtns = Array.from(document.querySelectorAll("#battlemap-library-modal .bm-tile"))
        .filter(t => t.querySelector(".bm-badge.is-video"))
        .map(t => t.querySelector("button[data-animate-bm-id]"));
      const videoTileAnimUniformDisabled = videoTileAnimBtns.length > 0 && videoTileAnimBtns.every(b => b && b.disabled && b.dataset.aiAnimVideoOnly === "true");

      // Mock RTX 4090 + installed LTX-Video 0.9.5 to verify active click -> centered Animate popup!
      window.fetch = async (url, init) => {
        if (String(url).includes("/api/platform/ai/hardware")) {
          return new Response(JSON.stringify({
            ok: true,
            hardware: {
              gpuDetected: true,
              gpuName: "NVIDIA GeForce RTX 4090",
              vendor: "nvidia",
              backend: "cuda",
              vramTotalMb: 24564,
              vramTotalGb: 24.0,
              systemRamMb: 65536,
              systemRamGb: 64.0,
              modules: {
                i2v: {
                  compatible: true,
                  recommendedModelId: "ltx-video-distilled",
                  models: [
                    { id: "ltx-video-distilled", name: "LTX-Video 0.9.5 (Fast)", simpleLabel: "LTX-Video 0.9.5", compatible: true, minVramGb: 10, diskGb: 24, diskLabel: "~24 GB Disk", vramLabel: "10+ GB VRAM", summary: "Fastest clip generation." },
                  ],
                },
                inpaint: { compatible: true, recommendedModelId: "flux2-klein-4b", models: [] },
              },
            },
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (String(url).includes("/api/platform/ai/models/status")) {
          return new Response(JSON.stringify({
            ok: true,
            status: {
              installing: false,
              targetModelId: null,
              models: {
                "ltx-video-distilled": { installed: true, gated: false },
                "wan22-ti2v-5b": { installed: false, gated: false },
                "wan21-flf2v-14b-fp8": { installed: false, gated: false },
              },
            },
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return origFetch(url, init);
      };
      try {
        await studio.refreshAiHardware({ forceRefresh: true });
        await new Promise(r => setTimeout(r, 120));
        const activeBtn = document.querySelector("#battlemap-library-modal button[data-animate-bm-id]:not([disabled])");
        const enabledWhenInstalled = Boolean(activeBtn && !activeBtn.disabled);
        activeBtn?.click();
        await new Promise(r => setTimeout(r, 120));
        const popupEl = document.getElementById("bm-animate-popup-overlay");
        const srcVerSel = document.getElementById("bm-anim-source-version");
        const srcVerOpts = Array.from(srcVerSel?.options || []).map(o => ({ text: o.text, disabled: o.disabled }));
        const hasVerLabelInput = Boolean(document.getElementById("bm-anim-version-label"));
        const modelSelOpts = Array.from(document.getElementById("bm-anim-model-select")?.options || []).map(o => o.value);
        const submitEnabled = document.getElementById("bm-anim-submit-btn")?.disabled === false;
        document.getElementById("bm-anim-close-btn")?.click();
        document.getElementById("bm-modal-close-btn")?.click();
        studio.setPref("i2vEnabled", false);
        return {
          countWhenDisabled,
          countWhenEnabledNoModel,
          allDisabledNoModel,
          videoTileAnimUniformDisabled,
          enabledWhenInstalled,
          popupOpened: Boolean(popupEl),
          hasSrcVerDropdown: Boolean(srcVerSel) && srcVerOpts.length >= 1,
          hasVerLabelInput,
          modelSelOpts,
          submitEnabled,
        };
      } finally {
        window.fetch = origFetch;
      }
    });
    assert.equal(animateUiCheck.countWhenDisabled, 0, "AI Animate button MUST NOT appear on tiles when Video Animator feature is disabled");
    assert.ok(animateUiCheck.countWhenEnabledNoModel > 0, "AI Animate button must appear on static image tiles once Video Animator is enabled");
    assert.equal(animateUiCheck.allDisabledNoModel, true, "AI Animate button must be disabled with notice if enabled before installing a video model");
    assert.equal(animateUiCheck.videoTileAnimUniformDisabled, true, "Video tiles must keep the exact same uniform AI Animate slot, disabled with a tooltip");
    assert.equal(animateUiCheck.enabledWhenInstalled, true, "AI Animate button must become clickable once a video model is installed");
    assert.equal(animateUiCheck.popupOpened, true, "Clicking AI Animate must open the Animate Battlemap with AI popup");
    assert.equal(animateUiCheck.hasSrcVerDropdown, true, "Animate popup must include an explicit Source version dropdown");
    assert.equal(animateUiCheck.hasVerLabelInput, true, "Animate popup must include optional new version name input");
    assert.deepEqual(animateUiCheck.modelSelOpts, ["ltx-video-distilled"], "Animate popup model picker must list only installed video models");
    assert.equal(animateUiCheck.submitEnabled, true);

    // Verify:
    //   1) Image & Video tiles have 100% uniform button rows & ZERO "Local" badge clutter
    //   2) Standalone Versions Manager popup is cleanly separated from AI Edit (with scroll-preserved Delete? confirmation!)
    //   3) "Versions" utility button never clips horizontally on any tile
    //   4) Mode-gated Settings tabs (Rooms / Play areas / Objects disabled in Wargame) & Animation scope tabs (Room/Inside/Outside vs Brush)
    //   5) Top-level Game-Scoped AI Features Hub + Nemesis & Lockdown Rules editable EVEN WHILE on Wargame / RPG!
    //   6) Topbar Live camera switch sits in .dashboard-camera-row (RPG figure detection removed & archived)
    const uxBatchCheck = await page.evaluate(async () => {
      const studio = window.TT_BEAMER_AI_STUDIO_SETTINGS;
      studio.setPref("i2vEnabled", true);
      document.getElementById("platform-battlemap-library-btn")?.click();
      await new Promise(r => setTimeout(r, 140));

      const localBadgeCount = document.querySelectorAll("#battlemap-library-modal .bm-local-badge").length;
      const tiles = Array.from(document.querySelectorAll("#battlemap-library-modal .bm-tile"));
      const imgTile = tiles.find(t => !t.querySelector(".bm-badge.is-video"));
      const vidTile = tiles.find(t => t.querySelector(".bm-badge.is-video"));
      const imgBtnCount = imgTile?.querySelectorAll(".bm-tile-footer button").length || 0;
      const vidBtnCount = vidTile?.querySelectorAll(".bm-tile-footer button").length || 0;
      const vidAiEditDisabled = Boolean(vidTile?.querySelector("button[data-open-bm-editor]")?.disabled);
      const vidVersBtn = vidTile?.querySelector("button[data-open-bm-versions]");
      const vidVersClickable = Boolean(vidVersBtn && !vidVersBtn.disabled);
      const allVersionsButtonsUnclipped = Array.from(document.querySelectorAll("#battlemap-library-modal button[data-open-bm-versions]"))
        .every(b => b.scrollWidth <= b.clientWidth + 1);

      // Click standalone Versions button on video tile -> opens dedicated Versions Manager popup!
      vidVersBtn?.click();
      await new Promise(r => setTimeout(r, 120));
      const versionsOverlayOpen = Boolean(document.getElementById("bm-versions-popup-overlay"));
      const vBody = document.getElementById("bm-versions-manager-body");
      if (vBody) vBody.scrollTop = 120;
      const beforeScroll = vBody?.scrollTop || 0;
      const delX = document.querySelector("#bm-versions-manager-list .bm-version-actions button.is-danger");
      delX?.click();
      await new Promise(r => setTimeout(r, 60));
      const afterScroll = document.getElementById("bm-versions-manager-body")?.scrollTop || 0;
      const confirmedLabel = document.querySelector("#bm-versions-manager-list .bm-tile-del-confirm")?.textContent?.trim() || "";
      const hasUploadVariant = Boolean(document.getElementById("bm-versions-upload-btn"));
      document.getElementById("bm-versions-close-btn")?.click();

      // Open Battlemap AI Editor on a video item directly -> verify locked banner + Manage Versions link & NO delete button inside AI Edit
      const vidId = vidTile?.querySelector("button[data-open-bm-editor]")?.dataset?.openBmEditor || "";
      window.TT_BEAMER_BATTLEMAP_EDITOR?.open?.(vidId);
      await new Promise(r => setTimeout(r, 140));
      const editorLocalBadgeCount = document.querySelectorAll("#battlemap-editor-modal .bm-local-badge").length;
      const editorVideoLocked = Boolean(document.getElementById("bm-editor-video-locked-banner"));
      const editorHasManageBtn = Boolean(document.getElementById("bm-editor-manage-versions-btn"));
      const editorHasDeleteBtn = Boolean(document.querySelector("#bm-editor-versions-list button.is-danger"));
      document.getElementById("bm-editor-close-btn")?.click();

      // Open Battlemap AI Editor on static image tile -> verify Animate button exists on static versions
      const firstImgId = imgTile?.querySelector("button[data-open-bm-editor]")?.dataset?.openBmEditor || "";
      window.TT_BEAMER_BATTLEMAP_EDITOR?.open?.(firstImgId);
      await new Promise(r => setTimeout(r, 140));
      const editorAnimBtnCount = document.querySelectorAll("#bm-editor-versions-list button[data-editor-animate-version]").length;
      document.getElementById("bm-editor-close-btn")?.click();
      document.getElementById("bm-modal-close-btn")?.click();
      studio.setPref("i2vEnabled", false);

      // Verify Settings mode-gated tabs under Wargame / RPG (Rooms, Play areas, Objects disabled!)
      document.getElementById("open-settings-view")?.click();
      await new Promise(r => setTimeout(r, 120));
      window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS?.syncSettingsSubtabVisibility?.();
      const settingsWargameDisabled = {
        rooms: Boolean(document.getElementById("settings-subtab-rooms")?.disabled),
        areas: Boolean(document.getElementById("settings-subtab-areas")?.disabled),
        objects: Boolean(document.getElementById("settings-subtab-objects")?.disabled),
        board: Boolean(document.getElementById("settings-subtab-board")?.disabled),
        ai: Boolean(document.getElementById("settings-subtab-ai")?.disabled),
      };

      // Verify Animation Editor scope tab gating: Wargame -> Brush enabled, Room/Inside/Outside disabled!
      document.getElementById("settings-subtab-animations")?.click();
      await new Promise(r => setTimeout(r, 160));
      const animScopesWargame = Object.fromEntries(
        Array.from(document.querySelectorAll(".anim-editor-scope-tabs button[data-anim-scope]")).map(b => [b.dataset.animScope, b.disabled])
      );
      // Switch Animation Editor board dropdown to a non-wargame board -> Brush disabled, Room/Inside/Outside enabled!
      const animSel = document.getElementById("anim-editor-board-select");
      let animScopesBoardGame = null;
      const nonWargameOpt = Array.from(animSel?.options || []).find(o => o.value && o.value !== "wargame");
      if (animSel && nonWargameOpt) {
        animSel.value = nonWargameOpt.value;
        animSel.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise(r => setTimeout(r, 100));
        animScopesBoardGame = Object.fromEntries(
          Array.from(document.querySelectorAll(".anim-editor-scope-tabs button[data-anim-scope]")).map(b => [b.dataset.animScope, b.disabled])
        );
      }
      document.getElementById("anim-editor-back")?.click();
      await new Promise(r => setTimeout(r, 100));

      // Verify top-level Game-Scoped AI Features Hub AND Nemesis & Lockdown Rules editable while on Wargame!
      document.getElementById("settings-subtab-ai")?.click();
      await new Promise(r => setTimeout(r, 320));
      const aiHubGroups = Array.from(document.querySelectorAll("#ai-module-tabs .ai-game-group")).map(g => ({
        group: g.dataset.aiGameGroup,
        label: g.querySelector(".ai-game-group-label")?.textContent?.trim() || "",
        headerPillCount: g.querySelectorAll(".ai-game-group-head .ai-scope-pill").length,
        modules: Array.from(g.querySelectorAll("button[data-ai-module]")).map(b => b.dataset.aiModule),
        modulePills: Object.fromEntries(
          Array.from(g.querySelectorAll("button[data-ai-module]")).map(b => [
            b.dataset.aiModule,
            b.querySelector(".ai-scope-pill")?.textContent?.trim() || "",
          ])
        ),
      }));
      const rulesBoardSelect = document.getElementById("xeno-rules-board-select");
      const rulesPlaystyleSelect = document.querySelector("[data-xeno-playstyle-select='1']");
      const nemesisRulesEditableOnWargame = Boolean(
        rulesBoardSelect && rulesBoardSelect.options.length >= 1 && rulesPlaystyleSelect && !rulesPlaystyleSelect.disabled
      );
      const rulesSelectedBoard = rulesBoardSelect?.value || "";
      document.getElementById("ai-page-back")?.click();
      document.getElementById("open-dashboard-view")?.click();
      await new Promise(r => setTimeout(r, 100));

      const topbarLiveCamInRow = Boolean(document.querySelector(".dashboard-camera-row #platform-live-camera-switch"));
      const figureDetectRemoved = !document.getElementById("platform-live-track") && !document.getElementById("platform-bm-mask-figures-toggle");

      return {
        localBadgeCount,
        editorLocalBadgeCount,
        imgBtnCount,
        vidBtnCount,
        vidAiEditDisabled,
        vidVersClickable,
        allVersionsButtonsUnclipped,
        versionsOverlayOpen,
        beforeScroll,
        afterScroll,
        confirmedLabel,
        hasUploadVariant,
        editorVideoLocked,
        editorHasManageBtn,
        editorHasDeleteBtn,
        editorAnimBtnCount,
        settingsWargameDisabled,
        animScopesWargame,
        animScopesBoardGame,
        aiHubGroups,
        nemesisRulesEditableOnWargame,
        rulesSelectedBoard,
        topbarLiveCamInRow,
        figureDetectRemoved,
      };
    });
    assert.equal(uxBatchCheck.localBadgeCount, 0, "Battlemap Library must have zero 'Local' badges");
    assert.equal(uxBatchCheck.editorLocalBadgeCount, 0, "Battlemap Editor must have zero 'Local' badges");
    assert.equal(uxBatchCheck.imgBtnCount, uxBatchCheck.vidBtnCount, `Image (${uxBatchCheck.imgBtnCount}) and Video (${uxBatchCheck.vidBtnCount}) tiles must have identical uniform button layout`);
    assert.equal(uxBatchCheck.vidAiEditDisabled, true, "Video tile AI Edit button must stay in the same slot but disabled");
    assert.equal(uxBatchCheck.vidVersClickable, true, "Dedicated Versions button must be clickable on every tile");
    assert.equal(uxBatchCheck.allVersionsButtonsUnclipped, true, "Versions button label must never clip horizontally");
    assert.equal(uxBatchCheck.versionsOverlayOpen, true, "Clicking Versions must open the standalone Versions Manager popup");
    assert.equal(uxBatchCheck.confirmedLabel, "Delete?", "First click on × in Versions Manager must enter Delete? confirmation");
    assert.equal(uxBatchCheck.hasUploadVariant, true, "Standalone Versions Manager must offer + Upload Variant");
    if (uxBatchCheck.beforeScroll > 0) {
      assert.equal(uxBatchCheck.afterScroll, uxBatchCheck.beforeScroll, "Clicking × (Delete?) in Versions Manager must preserve scroll position");
    }
    assert.equal(uxBatchCheck.editorVideoLocked, true, "Battlemap AI Editor must still visibly lock AI Inpaint for animated video versions");
    assert.equal(uxBatchCheck.editorHasManageBtn, true, "Battlemap AI Editor must link directly to standalone Versions Manager");
    assert.equal(uxBatchCheck.editorHasDeleteBtn, false, "Version deletion must live in standalone Versions Manager, cleanly separated from AI Edit");
    assert.ok(uxBatchCheck.editorAnimBtnCount >= 1, "Battlemap Editor Versions switcher must show Animate button on static versions when Video Animator is enabled");
    assert.deepEqual(uxBatchCheck.settingsWargameDisabled, { rooms: true, areas: true, objects: true, board: false, ai: false }, "Settings must grey out Rooms, Play areas & Objects in Wargame / RPG mode");
    assert.deepEqual(uxBatchCheck.animScopesWargame, { room: true, inside: true, outside: true, brush: false }, "Animations must grey out Room/Inside/Outside and keep Brush active in Wargame / RPG mode");
    if (uxBatchCheck.animScopesBoardGame) {
      assert.deepEqual(uxBatchCheck.animScopesBoardGame, { room: false, inside: false, outside: false, brush: true }, "Animations must grey out Brush for Board Games");
    }
    assert.equal(uxBatchCheck.aiHubGroups.length, 2, "AI Features hub must clearly separate Board Games vs Wargames/RPG at top level");
    assert.deepEqual(uxBatchCheck.aiHubGroups[0].modules, ["xeno", "vision"]);
    assert.match(uxBatchCheck.aiHubGroups[0].label, /Board Games|Nemesis/i);
    assert.equal(uxBatchCheck.aiHubGroups[0].headerPillCount, 0, "Board Games group header must not show a shared scope pill");
    assert.equal(uxBatchCheck.aiHubGroups[0].modulePills.xeno, "Cloud", "AI Intruder Player must show its own Cloud badge");
    assert.match(uxBatchCheck.aiHubGroups[0].modulePills.vision, /GPU|Local/i, "Piece Recognition must show its own local compute badge");
    assert.deepEqual(uxBatchCheck.aiHubGroups[1].modules, ["i2v", "inpaint"]);
    assert.match(uxBatchCheck.aiHubGroups[1].label, /Wargames|RPG|Battlemaps/i);
    assert.equal(uxBatchCheck.aiHubGroups[1].headerPillCount, 0, "Wargames/RPG group header must not show a shared scope pill");
    assert.equal(uxBatchCheck.aiHubGroups[1].modulePills.i2v, "Runs on your GPU", "Battlemap Animator must show its own GPU badge");
    assert.equal(uxBatchCheck.aiHubGroups[1].modulePills.inpaint, "Runs on your GPU", "Battlemap Create & Edit must show its own GPU badge");
    assert.equal(uxBatchCheck.nemesisRulesEditableOnWargame, true, "Nemesis & Lockdown Rules must be editable even while on Wargame / RPG board");
    assert.match(uxBatchCheck.rulesSelectedBoard, /^nemesis-/, "Nemesis Rules board picker must select a Nemesis/Lockdown board");
    assert.equal(uxBatchCheck.topbarLiveCamInRow, true, "Live camera switch must sit in the topbar .dashboard-camera-row slot");
    assert.equal(uxBatchCheck.figureDetectRemoved, true, "Shelved RPG figure detection toggles must not appear in v2.3.0 UI");

    // Verify responsive layout & zero horizontal clipping across Mobile (375), Tablet (768), Laptop (1024) & Desktop (1440)!
    for (const vp of [
      { width: 375, height: 812, name: "mobile-375" },
      { width: 768, height: 1024, name: "tablet-768" },
      { width: 1024, height: 768, name: "laptop-1024" },
      { width: 1440, height: 920, name: "desktop-1440" },
    ]) {
      await page.setViewport({ width: vp.width, height: vp.height });
      await wait(120);
      const vpCheck = await page.evaluate(async () => {
        const dashOverflow = document.documentElement.scrollWidth - window.innerWidth;
        document.getElementById("platform-battlemap-library-btn")?.click();
        await new Promise(r => setTimeout(r, 120));
        const libOverflow = document.documentElement.scrollWidth - window.innerWidth;
        const versUnclipped = Array.from(document.querySelectorAll("#battlemap-library-modal button[data-open-bm-versions]"))
          .every(b => b.scrollWidth <= b.clientWidth + 1);
        document.getElementById("bm-modal-close-btn")?.click();
        document.getElementById("open-settings-view")?.click();
        await new Promise(r => setTimeout(r, 80));
        document.getElementById("settings-subtab-ai")?.click();
        await new Promise(r => setTimeout(r, 120));
        const aiOverflow = document.documentElement.scrollWidth - window.innerWidth;
        document.getElementById("ai-page-back")?.click();
        document.getElementById("open-dashboard-view")?.click();
        return { dashOverflow, libOverflow, aiOverflow, versUnclipped };
      });
      assert.ok(vpCheck.dashOverflow <= 1, `${vp.name}: Dashboard horizontal overflow ${vpCheck.dashOverflow}px`);
      assert.ok(vpCheck.libOverflow <= 1, `${vp.name}: Library horizontal overflow ${vpCheck.libOverflow}px`);
      assert.ok(vpCheck.aiOverflow <= 1, `${vp.name}: AI Features horizontal overflow ${vpCheck.aiOverflow}px`);
      assert.equal(vpCheck.versUnclipped, true, `${vp.name}: Versions button must never clip`);
    }
    await page.setViewport({ width: 1440, height: 920 });

    // Verify customizable System & Negative Prompts in Settings -> AI AND inline inside Animate / Create / Editor popups!
    const promptCustomizationCheck = await page.evaluate(async () => {
      const studio = window.TT_BEAMER_AI_STUDIO_SETTINGS;
      const origFetch = window.fetch.bind(window);
      window.fetch = async (url, init) => {
        if (String(url).includes("/api/platform/ai/hardware")) {
          return new Response(JSON.stringify({
            ok: true,
            hardware: {
              gpuDetected: true,
              gpuName: "NVIDIA GeForce RTX 4090",
              vendor: "nvidia",
              backend: "cuda",
              vramTotalMb: 24564,
              vramTotalGb: 24.0,
              systemRamMb: 65536,
              systemRamGb: 64.0,
              modules: {
                i2v: {
                  compatible: true,
                  recommendedModelId: "wan21-flf2v-14b-fp8",
                  models: [
                    { id: "wan21-flf2v-14b-fp8", name: "Wan 2.2 I2V-A14B (High Quality · 4-bit)", simpleLabel: "Wan 2.2 I2V-A14B", compatible: true, minVramGb: 16, diskGb: 22, diskLabel: "~22 GB Disk", vramLabel: "16+ GB VRAM", summary: "Dual-expert MoE." },
                  ],
                },
                inpaint: {
                  compatible: true,
                  recommendedModelId: "flux2-klein-4b",
                  models: [
                    { id: "flux2-klein-4b", name: "FLUX.2 Klein 4B", simpleLabel: "FLUX.2 Klein 4B", compatible: true, minVramGb: 8, diskGb: 13, diskLabel: "~13 GB Disk", vramLabel: "8+ GB VRAM", summary: "Fast." },
                  ],
                },
              },
            },
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (String(url).includes("/api/platform/ai/models/status")) {
          return new Response(JSON.stringify({
            ok: true,
            status: {
              installing: false,
              targetModelId: null,
              models: {
                "wan21-flf2v-14b-fp8": { installed: true, gated: false },
                "flux2-klein-4b": { installed: true, gated: false },
              },
            },
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return origFetch(url, init);
      };
      try {
        studio.setPref("i2vEnabled", true);
        studio.setPref("inpaintEnabled", true);
        await studio.refreshAiHardware({ forceRefresh: true });

        // 1. Settings -> AI -> Video Animator prompt drawer
        studio.setActiveAiModule("i2v");
        await new Promise(r => setTimeout(r, 80));
        const i2vDrawer = document.getElementById("ai-i2v-prompt-drawer");
        i2vDrawer.open = true;
        const i2vSys = document.getElementById("ai-i2v-system-prompt");
        const i2vNeg = document.getElementById("ai-i2v-negative-prompt");
        const i2vDefaultHasPlaceholder = i2vSys.value.includes("{prompt}");
        i2vSys.value = "Overhead battlemap strictly still camera. {prompt}.";
        i2vSys.dispatchEvent(new Event("input", { bubbles: true }));
        i2vSys.dispatchEvent(new Event("change", { bubbles: true }));
        i2vNeg.value = "monsters, birds, ghosts, morphing";
        i2vNeg.dispatchEvent(new Event("input", { bubbles: true }));
        const afterSettingsCustom = studio.getPromptTemplates().custom;
        const settingsBadgeVisible = i2vDrawer.querySelector(".ai-model-badge.is-selected-pill")?.hidden === false;
        const settingsDrawerStayedOpen = i2vDrawer.open === true;

        // 2. Settings -> AI -> Battlemap Inpaint & Create prompt drawer
        studio.setActiveAiModule("inpaint");
        await new Promise(r => setTimeout(r, 80));
        const inpDrawer = document.getElementById("ai-inpaint-prompt-drawer");
        const hasAllInpaintInputs = Boolean(
          inpDrawer
          && document.getElementById("ai-inpaint-system-prompt")
          && document.getElementById("ai-inpaint-negative-prompt")
          && document.getElementById("ai-generate-system-prompt")
          && document.getElementById("ai-generate-negative-prompt")
          && document.getElementById("ai-inpaint-prompts-reset")
        );

        // 3. Inline drawer inside Animate Battlemap popup stays open on typing & syncs with Settings!
        document.getElementById("platform-battlemap-library-btn")?.click();
        await new Promise(r => setTimeout(r, 120));
        document.querySelector("#battlemap-library-modal button[data-animate-bm-id]")?.click();
        await new Promise(r => setTimeout(r, 120));
        const animDrawer = document.getElementById("bm-anim-prompt-settings-drawer");
        animDrawer.open = true;
        const animSys = document.getElementById("bm-anim-system-prompt");
        const animSyncedFromSettings = animSys.value === "Overhead battlemap strictly still camera. {prompt}.";
        animSys.value = "Custom inline animate prompt: {prompt}";
        animSys.dispatchEvent(new Event("input", { bubbles: true }));
        animSys.dispatchEvent(new Event("change", { bubbles: true }));
        const animDrawerStayedOpen = document.getElementById("bm-anim-prompt-settings-drawer")?.open === true;
        const animInlineSaved = studio.getPromptTemplates().custom.i2vSystemPrompt;
        document.getElementById("bm-anim-prompts-reset")?.click();
        const animResetCleared = studio.getPromptTemplates().custom.i2vSystemPrompt === "" && studio.getPromptTemplates().custom.i2vNegativePrompt === "";
        document.getElementById("bm-anim-close-btn")?.click();

        // 4. Inline drawer inside Create with AI popup
        document.getElementById("bm-modal-generate-ai-btn")?.click();
        await new Promise(r => setTimeout(r, 120));
        const genDrawer = document.getElementById("bm-gen-prompt-settings-drawer");
        genDrawer.open = true;
        const genSys = document.getElementById("bm-gen-system-prompt");
        genSys.value = "Top-down crisp ink map of {prompt}";
        genSys.dispatchEvent(new Event("input", { bubbles: true }));
        genSys.dispatchEvent(new Event("change", { bubbles: true }));
        const genDrawerStayedOpen = document.getElementById("bm-gen-prompt-settings-drawer")?.open === true;
        const genInlineSaved = studio.getPromptTemplates().custom.generateSystemPrompt;
        document.getElementById("bm-gen-prompts-reset")?.click();
        document.getElementById("bm-gen-close-btn")?.click();

        // 5. Inline drawer inside Battlemap Editor (AI Inpaint)
        const firstImgId = Array.from(document.querySelectorAll("#battlemap-library-modal .bm-tile"))
          .find(t => !t.querySelector(".bm-badge.is-video"))
          ?.querySelector("button[data-open-bm-editor]")?.dataset?.openBmEditor || "";
        window.TT_BEAMER_BATTLEMAP_EDITOR?.open?.(firstImgId);
        await new Promise(r => setTimeout(r, 140));
        const edDrawer = document.getElementById("bm-inpaint-prompt-settings-drawer");
        edDrawer.open = true;
        const edSys = document.getElementById("bm-inpaint-system-prompt");
        edSys.value = "Fill {tint} mask cleanly with {prompt}";
        edSys.dispatchEvent(new Event("input", { bubbles: true }));
        edSys.dispatchEvent(new Event("change", { bubbles: true }));
        const edDrawerStayedOpen = document.getElementById("bm-inpaint-prompt-settings-drawer")?.open === true;
        const edInlineSaved = studio.getPromptTemplates().custom.inpaintSystemPrompt;
        document.getElementById("bm-inpaint-prompts-reset")?.click();
        const edResetCleared = studio.getPromptTemplates().custom.inpaintSystemPrompt === "";
        document.getElementById("bm-editor-close-btn")?.click();
        document.getElementById("bm-modal-close-btn")?.click();
        studio.setPref("i2vEnabled", false);
        studio.setPref("inpaintEnabled", false);

        return {
          i2vDefaultHasPlaceholder,
          afterSettingsCustom,
          settingsBadgeVisible,
          settingsDrawerStayedOpen,
          hasAllInpaintInputs,
          animSyncedFromSettings,
          animDrawerStayedOpen,
          animInlineSaved,
          animResetCleared,
          genDrawerStayedOpen,
          genInlineSaved,
          edDrawerStayedOpen,
          edInlineSaved,
          edResetCleared,
        };
      } finally {
        window.fetch = origFetch;
      }
    });
    assert.equal(promptCustomizationCheck.i2vDefaultHasPlaceholder, true);
    assert.equal(promptCustomizationCheck.afterSettingsCustom.i2vSystemPrompt, "Overhead battlemap strictly still camera. {prompt}.");
    assert.equal(promptCustomizationCheck.afterSettingsCustom.i2vNegativePrompt, "monsters, birds, ghosts, morphing");
    assert.equal(promptCustomizationCheck.settingsBadgeVisible, true, "Customized pill must appear when user edits prompt settings");
    assert.equal(promptCustomizationCheck.settingsDrawerStayedOpen, true, "Settings prompt drawer must stay open while editing");
    assert.equal(promptCustomizationCheck.hasAllInpaintInputs, true, "Inpaint & Create prompt customization controls must exist in Settings -> AI");
    assert.equal(promptCustomizationCheck.animSyncedFromSettings, true, "Animate popup must sync custom prompts from Settings -> AI");
    assert.equal(promptCustomizationCheck.animDrawerStayedOpen, true, "Animate inline prompt drawer must stay open while typing");
    assert.equal(promptCustomizationCheck.animInlineSaved, "Custom inline animate prompt: {prompt}");
    assert.equal(promptCustomizationCheck.animResetCleared, true, "Animate prompt Reset must restore defaults");
    assert.equal(promptCustomizationCheck.genDrawerStayedOpen, true, "Create-with-AI inline prompt drawer must stay open while typing");
    assert.equal(promptCustomizationCheck.genInlineSaved, "Top-down crisp ink map of {prompt}");
    assert.equal(promptCustomizationCheck.edDrawerStayedOpen, true, "Battlemap Editor inline prompt drawer must stay open while typing");
    assert.equal(promptCustomizationCheck.edInlineSaved, "Fill {tint} mask cleanly with {prompt}");
    assert.equal(promptCustomizationCheck.edResetCleared, true, "Battlemap Editor prompt Reset must restore defaults");

    // Verify FX Brush first-click 2D fallback has ZERO rectangular flash (corner pixels outside brush circle MUST stay transparent)!
    const fxFlashCheck = await page.evaluate(() => {
      const ov = window.TT_BEAMER_PLATFORM_OVERLAY;
      const snap = ov?.getSnapshot?.();
      if (!ov || !snap) return { ok: false, reason: "no overlay" };
      // Render a single FX Brush dot onto a clean canvas while simulating shader still compiling (by rendering blood or fire)
      const c = document.createElement("canvas");
      c.width = 600;
      c.height = 400;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      const origSnap = structuredClone(snap);
      const testSnap = structuredClone(snap);
      testSnap.battlemap = null;
      testSnap.fog = { enabled: false, ops: [] };
      testSnap.stamps = [{
        id: "fx-flash-test-dot",
        kind: "fx-brush",
        brushAnimId: "brush-fire",
        fxMode: "paint",
        points: [[0.5, 0.5]],
        center: [0.5, 0.5],
        brushSizeIn: 3,
        brushOpacity: 0.95,
        brushHardness: 0.5,
      }];
      // Temporarily disable WebGL2 getContext on fresh canvases so the 2D fallback path (exact path during async shader compile!) runs
      const origGetCtx = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, opts) {
        if (type === "webgl2") return null;
        return origGetCtx.call(this, type, opts);
      };
      try {
        // Force a fresh group key (blood -> fire -> ice) so maskAlphaCanvas fallback is exercised
        testSnap.stamps[0].brushAnimId = "brush-ice";
        ov.setSnapshot(testSnap);
        ctx.clearRect(0, 0, c.width, c.height);
        ov.drawBoardPlatformOverlays(ctx, { id: "wargame", rooms: [] }, {
          boardId: "wargame",
          width: c.width,
          height: c.height,
          now: performance.now(),
          output: true,
        });
      } finally {
        HTMLCanvasElement.prototype.getContext = origGetCtx;
        ov.setSnapshot(origSnap);
      }
      // Center (300, 200) must have visible brush pixels; corner of padded bounding box (~220, 120) must be 100% transparent (alpha === 0)!
      const centerPx = ctx.getImageData(300, 200, 1, 1).data;
      const corner1 = ctx.getImageData(215, 115, 1, 1).data;
      const corner2 = ctx.getImageData(385, 285, 1, 1).data;
      return {
        ok: true,
        centerAlpha: centerPx[3],
        corner1Alpha: corner1[3],
        corner2Alpha: corner2[3],
      };
    });
    assert.equal(fxFlashCheck.ok, true);
    assert.ok(fxFlashCheck.centerAlpha > 40, `FX Brush center must render visibly (got alpha=${fxFlashCheck.centerAlpha})`);
    assert.equal(fxFlashCheck.corner1Alpha, 0, `FX Brush padded corner MUST be completely transparent on frame 1 (got alpha=${fxFlashCheck.corner1Alpha})`);
    assert.equal(fxFlashCheck.corner2Alpha, 0, `FX Brush opposite padded corner MUST be completely transparent on frame 1 (got alpha=${fxFlashCheck.corner2Alpha})`);

    // Filter out any external network errors if offline, verify zero JS runtime errors
    const jsErrors = errors.filter(e => !e.includes("Failed to load resource") && !e.includes("ERR_"));
    assert.deepEqual(jsErrors, [], `Expected zero JS console/page errors, got: ${JSON.stringify(jsErrors)}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    try { proc.kill("SIGTERM"); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("battlemap versioning: root deletion promotes v2 cleanly so zero versions are orphaned", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ttb-bm-ver-"));
  try {
    const svc = createBattlemapLibraryService({ battlemapsDir: tmpDir, enableThumbnails: false });
    const png = makeMinimalPng(320, 200);
    const base = (await svc.ingestBuffer(png, { filename: "tavern.png", title: "Tavern", author: "u/MapMaker" })).item;
    const v2 = (await svc.createVersion(base.id, { buffer: png, ext: ".png", versionLabel: "On Fire", editModelId: "flux2-klein-4b" })).item;
    const v3 = (await svc.createVersion(v2.id, { buffer: png, ext: ".png", versionLabel: "Ruined" })).item;
    assert.equal(v2.parentId, base.id);
    assert.equal(v2.author, "u/MapMaker", "Inpaint version must keep original creator author, NOT replace it with AI model");
    assert.equal(v3.parentId, base.id, "Editing v2 must still attach to the true root family");
    assert.equal(v3.versionNumber, 3);
    // Fully AI-generated battlemap stores model name as author & editModelId
    const aiGen = (await svc.ingestBuffer(png, {
      filename: "ww2-berlin.png",
      title: "WWII Berlin",
      source: "ai-generate",
      author: "FLUX.2 Klein 4B",
      editModelId: "flux2-klein-4b",
    })).item;
    assert.equal(aiGen.source, "ai-generate");
    assert.equal(aiGen.author, "FLUX.2 Klein 4B");
    assert.equal(aiGen.editModelId, "flux2-klein-4b");

    // Delete original root -> v2 becomes the new root and v3 re-links to v2!
    await svc.deleteItem(base.id);
    const fam = await svc.listVersions(v3.id);
    assert.equal(fam.versions.length, 2);
    assert.equal(fam.root.id, v2.id);
    assert.equal(fam.root.parentId, undefined);
    assert.equal(fam.versions[1].parentId, v2.id);

    // Creating an animated MP4 version attaches cleanly to the same version family with mediaType === "video"
    const fakeMp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
    const animVer = (await svc.createVersion(v2.id, {
      buffer: fakeMp4,
      ext: ".mp4",
      versionLabel: "Animated loop",
      editTool: "animate",
      editModelId: "ltx-video-distilled",
    })).item;
    assert.equal(animVer.parentId, v2.id);
    assert.equal(animVer.mediaType, "video");
    assert.equal(animVer.editTool, "animate");
    assert.equal(animVer.versionLabel, "Animated loop");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ai_i2v_worker build_motion_prompts & integer-frame loop crossfade: honors custom prompts, anti-creature guard & exact wrap seam", async () => {
  const pyCode = [
    "import importlib.util, json, numpy as np",
    "from PIL import Image",
    "spec = importlib.util.spec_from_file_location('ai_i2v_worker', 'builtin-addons/wargame/scripts/ai_i2v_worker.py')",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "p_def, n_def = mod.build_motion_prompts('Gentle wind swaying tree canopies', 'forest')",
    "p_bird, n_bird = mod.build_motion_prompts('Small birds flying over trees', 'forest')",
    "p_tpl, n_tpl = mod.build_motion_prompts('Swaying pines', 'forest', system_prompt='Locked camera. {prompt} Smooth loop.', negative_prompt='creatures, blur')",
    "p_app, _ = mod.build_motion_prompts('Flickering torches', 'dungeon', system_prompt='Overhead map')",
    "frames = [Image.fromarray(np.full((8, 8, 3), i * 3, dtype=np.uint8)) for i in range(60)]",
    "looped = mod.apply_exact_frame_loop_crossfade(frames, 24)",
    "wrap_diff = abs(int(np.asarray(looped[0])[0,0,0]) - int(np.asarray(looped[-1])[0,0,0]))",
    // Verify per-frame global exposure lock cancels +12 brightness pump & has zero frame-0 flash!
    "orig_test = Image.fromarray(np.full((64, 64, 3), 90, dtype=np.uint8))",
    "pump_frames = [Image.fromarray(np.full((64, 64, 3), 90 + int(14 * np.sin(np.pi * i / 19)), dtype=np.uint8)) for i in range(20)]",
    "fixed = mod.preserve_battlemap_sharpness(pump_frames, orig_test, max_long_out=64, loop_anchored=True)",
    "lums = [float(np.mean(np.asarray(im, dtype=np.float32))) for im in fixed]",
    "lum_swing = max(lums) - min(lums)",
    "print(json.dumps({'p_def': p_def, 'n_def': n_def, 'n_bird': n_bird, 'p_tpl': p_tpl, 'n_tpl': n_tpl, 'p_app': p_app, 'loop_len': len(looped), 'wrap_diff': wrap_diff, 'lum_swing': round(lum_swing, 3)}))",
  ].join("\n");
  const out = execFileSync("python3", ["-c", pyCode], { cwd: process.cwd(), encoding: "utf8" });
  const res = JSON.parse(out.trim());
  assert.match(res.p_def, /Gentle wind swaying tree canopies/);
  assert.match(res.p_def, /uninhabited|motionless/i, "Default positive prompt must keep scene uninhabited and solid terrain motionless even at CFG=1.0");
  assert.match(res.n_def, /creatures|animals|birds/i, "Default negative prompt must block unrequested hallucinated creatures");
  assert.doesNotMatch(res.n_bird, /birds/i, "Negative prompt must allow birds when user explicitly asks for birds");
  assert.equal(res.p_tpl, "Locked camera. Swaying pines Smooth loop.");
  assert.equal(res.n_tpl, "creatures, blur");
  assert.equal(res.p_app, "Overhead map. Flickering torches");
  assert.ok(res.loop_len >= 40, `Expected looped clip length >= 40, got ${res.loop_len}`);
  assert.equal(res.wrap_diff, 3, "Wrap seam (last -> first) MUST connect exact consecutive original frames");
  assert.ok(res.lum_swing < 1.0, `Expected global exposure lock swing < 1.0, got ${res.lum_swing}`);
});

test("launchers set TableTop Beamer window title, print version under ASCII art, and v2.3.1 lockstep + figure detection archive exist", () => {
  const bat = fs.readFileSync(path.join(process.cwd(), "start.bat"), "utf8");
  const ps1 = fs.readFileSync(path.join(process.cwd(), "start.ps1"), "utf8");
  const sh = fs.readFileSync(path.join(process.cwd(), "start.sh"), "utf8");
  const srv = fs.readFileSync(path.join(process.cwd(), "server.mjs"), "utf8");
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package-lock.json"), "utf8"));
  const cfg = fs.readFileSync(path.join(process.cwd(), "src/app/lib/shared/config.js"), "utf8");
  assert.match(bat, /title TableTop Beamer/);
  assert.match(ps1, /WindowTitle\s*=\s*'TableTop Beamer'/);
  assert.match(ps1, /TableTop Beamer \$AppVersion/);
  assert.match(sh, /\\033\]0;TableTop Beamer\\007/);
  assert.match(sh, /TableTop Beamer %s/);
  assert.match(srv, /\\x1b\]0;TableTop Beamer\\x07/);
  assert.equal(pkg.version, "2.4.0");
  assert.equal(lock.version, "2.4.0");
  assert.equal(lock.packages[""].version, "2.4.0");
  assert.match(cfg, /APP_VERSION\s*=\s*"2\.4\.0"/);
  assert.ok(fs.existsSync(path.join(process.cwd(), "docs/archive/wargame-figure-detection-and-mask.md")));
  assert.ok(fs.existsSync(path.join(process.cwd(), "archive/wargame-figure-detection/figure-detection-controls.snapshot.js")));
  assert.ok(fs.existsSync(path.join(process.cwd(), "archive/wargame-figure-detection/projector-blackout-mask.snapshot.js")));
  assert.ok(fs.existsSync(path.join(process.cwd(), "archive/wargame-figure-detection/server-detect-bases.snapshot.mjs")));
});
