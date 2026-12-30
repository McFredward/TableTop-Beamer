// Dedicated HTTP route handler for the Wargame / RPG built-in add-on:
//   - Battlemap Library & Version Manager (/api/platform/battlemaps/*)
//   - Online Battlemap Sources & SSRF-guarded video hover proxy (/api/platform/battlemaps/sources/*)
//   - Local AI Battlemap Inpaint, Generate & Video Animate jobs (/api/platform/battlemaps/{inpaint,generate,animate}*)
//   - Active Tabletop Battlemap selector (/api/platform/battlemap)
//   - Reusable Tabletop Kits export/import (/api/platform/kits/{export,import})

import {
  BATTLEMAP_SORT_OPTIONS,
  EXTERNAL_PORTAL_LINKS,
} from "../page/domain/battlemap-library.js";
import {
  assertSafeRemoteUrl,
  createBattlemapLibraryService,
} from "./battlemap-library.mjs";
import { createBattlemapSourcesService } from "./battlemap-sources.mjs";
import {
  BUILTIN_KITS,
  exportKitFromBoard,
  mergeKitIntoBoard,
} from "./platform-kits.mjs";

export function createWargameRouteHandler({
  platformService,
  getActiveBoardId,
  getBoard,
  persistBoardFull = null,
  battlemapsDir = null,
  battlemapLibrary = null,
  battlemapSources = null,
  aiLocalModels = null,
  readRawBody = null,
  parseJsonBody,
  sendJson,
}) {
  const bmLibrary = battlemapLibrary || (battlemapsDir ? createBattlemapLibraryService({ battlemapsDir }) : null);
  const bmSources = battlemapSources || (bmLibrary ? createBattlemapSourcesService({ libraryService: bmLibrary }) : null);

  function requireSameOrigin(req, res) {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
      sendJson(res, 403, { error: "Cross-origin requests are not allowed." });
      return false;
    }
    return true;
  }

  return async function handleWargameRoute(req, res, routePath, searchParams) {
    if (
      !routePath.startsWith("/api/platform/battlemaps")
      && routePath !== "/api/platform/battlemap"
      && !routePath.startsWith("/api/platform/kits")
      && !routePath.startsWith("/api/platform/ai/models")
    ) {
      return false;
    }

    try {
      const boardId = searchParams.get("boardId") || getActiveBoardId?.();

      // GET /api/platform/ai/models/status — live install status & progress for local Battlemap AI models
      if (routePath === "/api/platform/ai/models/status" && req.method === "GET") {
        sendJson(res, 200, { ok: true, status: aiLocalModels?.getStatus?.() ?? { installing: false, models: {} } });
        return true;
      }

      // POST /api/platform/ai/models/install — trigger on-demand install + weight download with progress tracking
      if (routePath === "/api/platform/ai/models/install" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (!aiLocalModels) { sendJson(res, 503, { ok: false, error: "Local AI model manager is unavailable." }); return true; }
        const body = await parseJsonBody(req);
        const result = await aiLocalModels.startInstall(body.modelId, { hfToken: body.hfToken || "" });
        if (!result.ok) {
          sendJson(res, result.statusCode || 400, { ok: false, error: result.error });
          return true;
        }
        sendJson(res, 200, result);
        return true;
      }

      // POST /api/platform/ai/models/cancel — cancel an active local model download/installation
      if (routePath === "/api/platform/ai/models/cancel" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        sendJson(res, 200, aiLocalModels?.cancelInstall?.() ?? { ok: true });
        return true;
      }

      // DELETE /api/platform/ai/models — remove locally downloaded model weights to free disk space
      if (routePath === "/api/platform/ai/models" && req.method === "DELETE") {
        if (!requireSameOrigin(req, res)) return true;
        if (!aiLocalModels) { sendJson(res, 503, { ok: false, error: "Local AI model manager is unavailable." }); return true; }
        const body = await parseJsonBody(req);
        const result = aiLocalModels.removeModel(body.modelId || searchParams.get("modelId") || "");
        if (!result.ok) {
          sendJson(res, result.statusCode || 400, { ok: false, error: result.error });
          return true;
        }
        sendJson(res, 200, result);
        return true;
      }

      // GET /api/platform/battlemaps — list Battlemap Library (items, categories, custom catalogs, sort options)
      if (routePath === "/api/platform/battlemaps" && req.method === "GET") {
        if (!bmLibrary) {
          sendJson(res, 200, {
            ok: true,
            items: [],
            categories: [],
            customCategories: [],
            customCatalogs: [],
            sortOptions: BATTLEMAP_SORT_OPTIONS,
            portals: EXTERNAL_PORTAL_LINKS,
          });
          return true;
        }
        const lib = await bmLibrary.list();
        sendJson(res, 200, {
          ok: true,
          ...lib,
          sortOptions: BATTLEMAP_SORT_OPTIONS,
          portals: EXTERNAL_PORTAL_LINKS,
        });
        return true;
      }

      // PATCH /api/platform/battlemaps — update battlemap metadata (title, category, tags, favorite, remembered settings)
      if (routePath === "/api/platform/battlemaps" && req.method === "PATCH") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary) { sendJson(res, 503, { error: "Battlemap library storage is unavailable." }); return true; }
        const body = await parseJsonBody(req);
        const key = body.name || body.id || body.src;
        if (!key) { sendJson(res, 400, { error: "Battlemap name or id is required." }); return true; }
        const item = await bmLibrary.updateItem(key, body);
        if (!item) { sendJson(res, 404, { error: "Battlemap not found in library." }); return true; }
        sendJson(res, 200, { ok: true, item });
        return true;
      }

      // POST /api/platform/battlemaps/upload — upload image, video, .zip map pack, or .dd2vtt/.uvtt
      if (routePath === "/api/platform/battlemaps/upload" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary || typeof readRawBody !== "function") {
          sendJson(res, 503, { error: "Battlemap upload storage is unavailable." });
          return true;
        }
        const rawHeaderName = decodeURIComponent(String(req.headers["x-battlemap-filename"] || searchParams.get("filename") || "battlemap.jpg"));
        const rawCategory = req.headers["x-battlemap-category"]
          ? decodeURIComponent(String(req.headers["x-battlemap-category"]))
          : (searchParams.get("category") || undefined);
        const rawTitle = req.headers["x-battlemap-title"]
          ? decodeURIComponent(String(req.headers["x-battlemap-title"]))
          : (searchParams.get("title") || undefined);
        const rawTags = req.headers["x-battlemap-tags"]
          ? decodeURIComponent(String(req.headers["x-battlemap-tags"]))
          : (searchParams.get("tags") || undefined);
        const buf = await readRawBody(req, { maxBytes: 250 * 1024 * 1024 });
        if (!buf?.length) { sendJson(res, 400, { error: "Empty battlemap upload." }); return true; }
        try {
          const result = await bmLibrary.ingestBuffer(buf, {
            filename: rawHeaderName,
            title: rawTitle,
            category: rawCategory,
            tags: rawTags,
            source: "upload",
          });
          sendJson(res, 201, { ok: true, item: result.item, items: result.items });
        } catch (uploadErr) {
          sendJson(res, 400, { error: uploadErr?.message || "Invalid battlemap upload." });
        }
        return true;
      }

      // DELETE /api/platform/battlemaps — remove a saved battlemap file & metadata from the library
      if (routePath === "/api/platform/battlemaps" && req.method === "DELETE") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary) { sendJson(res, 200, { ok: true, removed: false }); return true; }
        const body = await parseJsonBody(req);
        const key = String(body.name || body.id || searchParams.get("name") || "").trim();
        if (!key) { sendJson(res, 400, { error: "Invalid battlemap filename." }); return true; }
        const resDel = await bmLibrary.deleteItem(key);
        if (!resDel.removed) {
          sendJson(res, 400, { error: "Invalid battlemap filename." });
          return true;
        }
        const targetBoardId = body.boardId || boardId;
        const curSnap = platformService.getSnapshot(targetBoardId);
        if (curSnap?.battlemap?.src === `/config/battlemaps/${resDel.name}`) {
          platformService.setBattlemap(targetBoardId, null);
        }
        sendJson(res, 200, { ok: true, removed: true, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      // GET / POST / PATCH /api/platform/battlemaps/versions — list, create, or rename saved versions of a battlemap
      if (routePath === "/api/platform/battlemaps/versions") {
        if (!bmLibrary) { sendJson(res, 503, { error: "Battlemap library storage is unavailable." }); return true; }
        if (req.method === "GET") {
          const id = String(searchParams.get("id") || searchParams.get("name") || "").trim();
          if (!id) { sendJson(res, 400, { error: "Missing battlemap id." }); return true; }
          const family = await bmLibrary.listVersions(id);
          if (!family) { sendJson(res, 404, { error: "Battlemap not found." }); return true; }
          sendJson(res, 200, { ok: true, ...family });
          return true;
        }
        if (req.method === "POST") {
          if (!requireSameOrigin(req, res)) return true;
          const body = await parseJsonBody(req, { maxBytes: 40 * 1024 * 1024 });
          const parentId = String(body.parentId || body.mapId || "").trim();
          const dataUrl = String(body.imageDataUrl || "").trim();
          if (!parentId || !dataUrl.startsWith("data:")) {
            sendJson(res, 400, { error: "parentId and imageDataUrl are required." });
            return true;
          }
          const m = /^data:(image\/(?:png|jpeg|jpg|webp)|video\/(?:mp4|webm|quicktime));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
          if (!m) {
            sendJson(res, 400, { error: "Unsupported data URL format for battlemap version." });
            return true;
          }
          const mime = m[1].toLowerCase();
          const extMap = { "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/webp": ".webp", "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov" };
          const buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
          try {
            const created = await bmLibrary.createVersion(parentId, {
              buffer: buf,
              ext: extMap[mime] || ".png",
              versionLabel: body.versionLabel || null,
              editPrompt: body.editPrompt || null,
              editTool: body.editTool || "manual",
              editModelId: body.editModelId || null,
              title: body.title || null,
            });
            sendJson(res, 201, { ok: true, ...created });
          } catch (verErr) {
            sendJson(res, 400, { error: verErr?.message || "Could not create battlemap version." });
          }
          return true;
        }
        if (req.method === "PATCH") {
          if (!requireSameOrigin(req, res)) return true;
          const body = await parseJsonBody(req);
          const id = String(body.id || body.name || "").trim();
          if (!id) { sendJson(res, 400, { error: "Missing version id." }); return true; }
          const updated = await bmLibrary.updateItem(id, {
            ...(body.versionLabel !== undefined ? { versionLabel: body.versionLabel } : {}),
            ...(body.title !== undefined ? { title: body.title } : {}),
          });
          if (!updated) { sendJson(res, 404, { error: "Battlemap version not found." }); return true; }
          const family = await bmLibrary.listVersions(updated.id);
          sendJson(res, 200, { ok: true, item: updated, ...(family ? { rootId: family.rootId, versions: family.versions } : {}) });
          return true;
        }
      }

      // GET /api/platform/battlemaps/inpaint/status — poll active local AI battlemap edit progress
      if (routePath === "/api/platform/battlemaps/inpaint/status" && req.method === "GET") {
        sendJson(res, 200, { ok: true, job: aiLocalModels?.getInpaintJobStatus?.() ?? null });
        return true;
      }

      // POST /api/platform/battlemaps/inpaint/cancel — cancel running local AI battlemap edit
      if (routePath === "/api/platform/battlemaps/inpaint/cancel" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        sendJson(res, 200, aiLocalModels?.cancelInpaintJob?.() ?? { ok: true });
        return true;
      }

      // POST /api/platform/battlemaps/inpaint — run local AI mask inpainting & save result as new version
      if (routePath === "/api/platform/battlemaps/inpaint" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary || !aiLocalModels) { sendJson(res, 503, { error: "Battlemap library storage is unavailable." }); return true; }
        const body = await parseJsonBody(req, { maxBytes: 25 * 1024 * 1024 });
        const mapId = String(body.mapId || body.id || "").trim();
        const prompt = String(body.prompt || "").trim();
        const maskDataUrl = String(body.maskDataUrl || "").trim();
        if (!mapId) { sendJson(res, 400, { error: "Missing battlemap id." }); return true; }
        if (!prompt) { sendJson(res, 400, { error: "Please describe what you want to add or change." }); return true; }
        const maskMatch = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/i.exec(maskDataUrl);
        if (!maskMatch) { sendJson(res, 400, { error: "Please draw a rectangle or brush area on the battlemap first." }); return true; }
        const item = await bmLibrary.getItem(mapId);
        if (!item) { sendJson(res, 404, { error: "Battlemap not found in library." }); return true; }
        if (item.mediaType === "video") {
          sendJson(res, 400, { error: "AI Inpainting supports image battlemaps (PNG / JPG / WEBP)." });
          return true;
        }
        const imagePath = bmLibrary.getAbsPath(item);
        const maskBuffer = Buffer.from(maskMatch[1].replace(/\s+/g, ""), "base64");
        const editTool = ["rect", "brush", "mixed"].includes(body.editTool) ? body.editTool : "brush";
        const versionLabel = typeof body.versionLabel === "string" && body.versionLabel.trim()
          ? body.versionLabel.trim().slice(0, 80)
          : prompt.slice(0, 44);
        const result = aiLocalModels.startInpaintJob({
          modelId: typeof body.modelId === "string" ? body.modelId.trim() : null,
          mapId: item.id,
          imagePath,
          maskBuffer,
          prompt,
          systemPrompt: typeof body.systemPrompt === "string" ? body.systemPrompt.trim().slice(0, 1800) : "",
          negativePrompt: typeof body.negativePrompt === "string" ? body.negativePrompt.trim().slice(0, 1200) : "",
          quantization: typeof body.quantization === "string" ? body.quantization.trim() : "auto",
          speedMode: typeof body.speedMode === "string" ? body.speedMode.trim() : "fast",
          strength: Number(body.strength) || 0.88,
          steps: Number.isFinite(Number(body.steps)) && Number(body.steps) > 0 ? Number(body.steps) : 0,
          seed: Number.isFinite(Number(body.seed)) ? Number(body.seed) : -1,
          onComplete: async (outBuf, usedModelId) => {
            return bmLibrary.createVersion(item.id, {
              buffer: outBuf,
              ext: ".png",
              versionLabel,
              editPrompt: prompt,
              editTool,
              editModelId: usedModelId,
            });
          },
        });
        if (!result.ok) {
          sendJson(res, result.statusCode || 400, {
            ok: false,
            error: result.error,
            ...(result.needsSetup ? { needsSetup: true, modelId: result.modelId } : {}),
          });
          return true;
        }
        sendJson(res, 202, result);
        return true;
      }

      // GET /api/platform/battlemaps/generate/status — poll active local AI text-to-battlemap generation
      if (routePath === "/api/platform/battlemaps/generate/status" && req.method === "GET") {
        sendJson(res, 200, { ok: true, job: aiLocalModels?.getInpaintJobStatus?.() ?? null });
        return true;
      }

      // POST /api/platform/battlemaps/generate/cancel — cancel running local AI battlemap generation
      if (routePath === "/api/platform/battlemaps/generate/cancel" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        sendJson(res, 200, aiLocalModels?.cancelInpaintJob?.() ?? { ok: true });
        return true;
      }

      // POST /api/platform/battlemaps/generate — generate a new battlemap from a text prompt
      if (routePath === "/api/platform/battlemaps/generate" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary || !aiLocalModels) { sendJson(res, 503, { error: "Battlemap library storage is unavailable." }); return true; }
        const body = await parseJsonBody(req, { maxBytes: 1024 * 1024 });
        const prompt = String(body.prompt || "").trim();
        if (!prompt) { sendJson(res, 400, { error: "Please describe the battlemap you want to generate." }); return true; }
        const rawTitle = typeof body.title === "string" ? body.title.trim().slice(0, 100) : "";
        const title = rawTitle || prompt.slice(0, 60).replace(/[.,;:!?]+$/, "").trim() || "AI Battlemap";
        const category = typeof body.category === "string" && body.category.trim() && body.category.trim() !== "auto"
          ? body.category.trim()
          : undefined;
        const safeSlug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "ai-battlemap";
        const result = aiLocalModels.startGenerateJob({
          modelId: typeof body.modelId === "string" ? body.modelId.trim() : null,
          prompt,
          systemPrompt: typeof body.systemPrompt === "string" ? body.systemPrompt.trim().slice(0, 1800) : "",
          negativePrompt: typeof body.negativePrompt === "string" ? body.negativePrompt.trim().slice(0, 1200) : "",
          aspectRatio: typeof body.aspectRatio === "string" ? body.aspectRatio.trim() : "16:9",
          includeGrid: Boolean(body.includeGrid),
          quantization: typeof body.quantization === "string" ? body.quantization.trim() : "auto",
          speedMode: typeof body.speedMode === "string" ? body.speedMode.trim() : "fast",
          steps: Number.isFinite(Number(body.steps)) && Number(body.steps) > 0 ? Number(body.steps) : 0,
          seed: Number.isFinite(Number(body.seed)) ? Number(body.seed) : -1,
          onComplete: async (outBuf, usedModelId) => {
            const modelLabels = {
              "flux2-klein-4b": "FLUX.2 Klein 4B",
              "flux2-klein-9b": "FLUX.2 Klein 9B",
              "qwen-image-edit-2511": "Qwen-Image-Edit 2511",
            };
            const modelAuthor = modelLabels[usedModelId] || usedModelId || "Local AI";
            return bmLibrary.ingestBuffer(outBuf, {
              filename: `${safeSlug}.png`,
              title,
              category,
              tags: ["ai-generated"],
              source: "ai-generate",
              author: modelAuthor,
              editPrompt: prompt,
              editModelId: usedModelId,
            });
          },
        });
        if (!result.ok) {
          sendJson(res, result.statusCode || 400, {
            ok: false,
            error: result.error,
            ...(result.needsSetup ? { needsSetup: true, modelId: result.modelId } : {}),
          });
          return true;
        }
        sendJson(res, 202, result);
        return true;
      }

      // GET /api/platform/battlemaps/animate/status — poll active local AI video animation progress
      if (routePath === "/api/platform/battlemaps/animate/status" && req.method === "GET") {
        sendJson(res, 200, { ok: true, job: aiLocalModels?.getAnimateJobStatus?.() ?? null });
        return true;
      }

      // POST /api/platform/battlemaps/animate/cancel — cancel running local AI battlemap animation
      if (routePath === "/api/platform/battlemaps/animate/cancel" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        sendJson(res, 200, aiLocalModels?.cancelAnimateJob?.() ?? { ok: true });
        return true;
      }

      // POST /api/platform/battlemaps/animate — animate a static image battlemap into a seamless looping MP4 version
      if (routePath === "/api/platform/battlemaps/animate" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary || !aiLocalModels) { sendJson(res, 503, { error: "Battlemap library storage is unavailable." }); return true; }
        const body = await parseJsonBody(req, { maxBytes: 1024 * 1024 });
        const mapId = String(body.mapId || body.id || "").trim();
        const prompt = String(body.prompt || "").trim();
        if (!mapId) { sendJson(res, 400, { error: "Missing battlemap id." }); return true; }
        const item = await bmLibrary.getItem(mapId);
        if (!item) { sendJson(res, 404, { error: "Battlemap not found in library." }); return true; }
        if (item.mediaType === "video") {
          sendJson(res, 400, { error: "This battlemap is already a video. Choose a static image battlemap to animate." });
          return true;
        }
        const imagePath = bmLibrary.getAbsPath(item);
        const versionLabel = typeof body.versionLabel === "string" && body.versionLabel.trim()
          ? body.versionLabel.trim().slice(0, 80)
          : (prompt ? `Animated · ${prompt.slice(0, 32)}` : "Animated loop");
        const result = aiLocalModels.startAnimateJob({
          modelId: typeof body.modelId === "string" ? body.modelId.trim() : null,
          mapId: item.id,
          imagePath,
          prompt,
          systemPrompt: typeof body.systemPrompt === "string" ? body.systemPrompt.trim().slice(0, 1800) : "",
          negativePrompt: typeof body.negativePrompt === "string" ? body.negativePrompt.trim().slice(0, 1200) : "",
          category: item.category || "",
          quantization: typeof body.quantization === "string" ? body.quantization.trim() : "auto",
          loopStrategy: typeof body.loopStrategy === "string" ? body.loopStrategy.trim() : "flf2v-native",
          durationSec: Number(body.durationSec) || 4,
          steps: Number.isFinite(Number(body.steps)) && Number(body.steps) > 0 ? Number(body.steps) : 0,
          seed: Number.isFinite(Number(body.seed)) ? Number(body.seed) : -1,
          onComplete: async (outBuf, usedModelId) => {
            return bmLibrary.createVersion(item.id, {
              buffer: outBuf,
              ext: ".mp4",
              versionLabel,
              editPrompt: prompt || "Seamless looping ambient animation",
              editTool: "animate",
              editModelId: usedModelId,
            });
          },
        });
        if (!result.ok) {
          sendJson(res, result.statusCode || 400, {
            ok: false,
            error: result.error,
            ...(result.needsSetup ? { needsSetup: true, modelId: result.modelId } : {}),
          });
          return true;
        }
        sendJson(res, 202, result);
        return true;
      }

      // POST / DELETE /api/platform/battlemaps/categories — manage custom user categories
      if (routePath === "/api/platform/battlemaps/categories") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary) { sendJson(res, 503, { error: "Battlemap library storage is unavailable." }); return true; }
        const body = await parseJsonBody(req);
        if (req.method === "POST") {
          try {
            const added = await bmLibrary.addCategory(body.label || body.name);
            sendJson(res, 201, { ok: true, ...added });
          } catch (catErr) {
            sendJson(res, 400, { error: catErr?.message || "Invalid category name." });
          }
          return true;
        }
        if (req.method === "DELETE") {
          try {
            const removed = await bmLibrary.removeCategory(body.id || searchParams.get("id"));
            sendJson(res, 200, { ok: true, ...removed });
          } catch (catErr) {
            sendJson(res, 400, { error: catErr?.message || "Cannot delete category." });
          }
          return true;
        }
      }

      // GET /api/platform/battlemaps/sources — list built-in & custom online map sources + external portals
      if (routePath === "/api/platform/battlemaps/sources" && req.method === "GET") {
        if (!bmSources) {
          sendJson(res, 200, { ok: true, sources: [], portals: EXTERNAL_PORTAL_LINKS });
          return true;
        }
        const info = await bmSources.listSources();
        sendJson(res, 200, { ok: true, ...info });
        return true;
      }

      // GET /api/platform/battlemaps/sources/browse — browse/search an online source or custom catalog
      if (routePath === "/api/platform/battlemaps/sources/browse" && req.method === "GET") {
        if (!bmSources) { sendJson(res, 503, { error: "Online battlemap sources are unavailable." }); return true; }
        const source = searchParams.get("source") || "dysonlogos";
        const query = searchParams.get("q") || searchParams.get("query") || "";
        const subFilter = searchParams.get("subFilter") || "";
        const mediaType = searchParams.get("mediaType") || "all";
        const page = Math.max(1, Number(searchParams.get("page")) || 1);
        const perPage = Math.max(6, Math.min(36, Number(searchParams.get("perPage")) || 24));
        try {
          const result = await bmSources.browse({ source, query, subFilter, mediaType, page, perPage });
          sendJson(res, 200, { ok: true, ...result });
        } catch (browseErr) {
          sendJson(res, 502, { error: browseErr?.message || "Could not fetch online battlemap source." });
        }
        return true;
      }

      // GET /api/platform/battlemaps/sources/preview-video — SSRF-guarded range proxy for hovering online video battlemaps
      if (routePath === "/api/platform/battlemaps/sources/preview-video" && req.method === "GET") {
        const rawUrl = String(searchParams.get("url") || "").trim();
        if (!rawUrl) { sendJson(res, 400, { error: "Missing url parameter." }); return true; }
        try {
          await assertSafeRemoteUrl(rawUrl);
        } catch (ssrfErr) {
          sendJson(res, 400, { error: ssrfErr?.message || "Invalid video preview URL." });
          return true;
        }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 14_000);
        const onClose = () => { try { ctrl.abort(); } catch {} };
        req.once("close", onClose);
        try {
          const upstreamHeaders = {
            "User-Agent": "TableTopBeamer/2.2 (+https://github.com/tt-beamer)",
            "Accept": "video/*,*/*;q=0.5",
          };
          if (typeof req.headers.range === "string" && /^bytes=\d*-\d*$/i.test(req.headers.range.trim())) {
            upstreamHeaders.Range = req.headers.range.trim();
          }
          const up = await fetch(rawUrl, { headers: upstreamHeaders, redirect: "follow", signal: ctrl.signal });
          if (!up.ok && up.status !== 206) {
            sendJson(res, 502, { error: `Video preview upstream returned ${up.status}` });
            return true;
          }
          const ctype = String(up.headers.get("content-type") || "").toLowerCase();
          const isVideoCtype = ctype.startsWith("video/")
            || ((ctype === "" || ctype.includes("octet-stream")) && /\.(?:mp4|webm|mov)(?:\?|$)/i.test(rawUrl));
          if (!isVideoCtype) {
            sendJson(res, 415, { error: "Upstream resource is not a video stream." });
            return true;
          }
          const outHeaders = {
            "Content-Type": ctype.startsWith("video/") ? ctype : "video/mp4",
            "Cache-Control": "public, max-age=300",
            "Accept-Ranges": up.headers.get("accept-ranges") || "bytes",
          };
          const cl = up.headers.get("content-length");
          if (cl) outHeaders["Content-Length"] = cl;
          const cr = up.headers.get("content-range");
          if (cr) outHeaders["Content-Range"] = cr;
          res.writeHead(up.status === 206 ? 206 : 200, outHeaders);
          if (up.body) {
            const reader = up.body.getReader();
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done || res.destroyed) break;
                if (value && value.length) {
                  if (!res.write(Buffer.from(value))) {
                    await new Promise(r => res.once("drain", r));
                  }
                }
              }
            } finally {
              try { reader.cancel(); } catch {}
            }
          }
          if (!res.writableEnded) res.end();
        } catch (proxyErr) {
          if (!res.headersSent) {
            sendJson(res, 502, { error: proxyErr?.message || "Video preview failed." });
          } else if (!res.writableEnded) {
            res.end();
          }
        } finally {
          clearTimeout(timer);
          req.off("close", onClose);
        }
        return true;
      }

      // POST /api/platform/battlemaps/sources/download — download from online source OR direct URL into local library
      if (routePath === "/api/platform/battlemaps/sources/download" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmSources) { sendJson(res, 503, { error: "Online battlemap sources are unavailable." }); return true; }
        const body = await parseJsonBody(req);
        try {
          const result = await bmSources.downloadToLibrary({
            ...body,
            downloadUrl: body.downloadUrl || body.url,
          });
          sendJson(res, 201, { ok: true, ...result });
        } catch (dlErr) {
          sendJson(res, 400, { error: dlErr?.message || "Battlemap download failed." });
        }
        return true;
      }

      // POST / DELETE /api/platform/battlemaps/sources/catalogs — add or remove custom JSON / GitHub map catalogs
      if (routePath === "/api/platform/battlemaps/sources/catalogs") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary) { sendJson(res, 503, { error: "Battlemap library storage is unavailable." }); return true; }
        const body = await parseJsonBody(req);
        if (req.method === "POST") {
          try {
            const added = await bmLibrary.addCustomCatalog({ name: body.name, url: body.url, kind: body.kind });
            sendJson(res, 201, { ok: true, ...added });
          } catch (catErr) {
            sendJson(res, 400, { error: catErr?.message || "Could not add custom catalog." });
          }
          return true;
        }
        if (req.method === "DELETE") {
          const removed = await bmLibrary.removeCustomCatalog(body.id || searchParams.get("id"));
          sendJson(res, 200, { ok: true, ...removed });
          return true;
        }
      }

      // PUT /api/platform/battlemap — activate, update, or clear the active battlemap on the tabletop
      if (routePath === "/api/platform/battlemap" && req.method === "PUT") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const battlemap = platformService.setBattlemap(targetBoardId, body.clear ? null : (body.battlemap ?? body));
        if (bmLibrary && battlemap?.src) {
          const settingsPatch = body.persistMapSettings && typeof body.persistMapSettings === "object"
            ? body.persistMapSettings
            : null;
          if (body.touchUsed === true || settingsPatch) {
            await bmLibrary.recordMapSettingsBySrc(battlemap.src, settingsPatch, { touchUsed: body.touchUsed === true }).catch(() => {});
          }
        }
        sendJson(res, 200, { ok: true, battlemap, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      // POST /api/platform/kits/export — export reusable kit JSON from a board
      if (routePath === "/api/platform/kits/export" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const board = getBoard(targetBoardId);
        if (!board) { sendJson(res, 404, { error: `Board '${targetBoardId}' not found.` }); return true; }
        const kit = exportKitFromBoard(board, body);
        sendJson(res, 200, { ok: true, kit });
        return true;
      }

      // POST /api/platform/kits/import — merge a builtin or uploaded kit into any target board
      if (routePath === "/api/platform/kits/import" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const board = getBoard(targetBoardId);
        if (!board) { sendJson(res, 404, { error: `Board '${targetBoardId}' not found.` }); return true; }
        const kit = body.kitId && BUILTIN_KITS[body.kitId] ? BUILTIN_KITS[body.kitId] : body.kit;
        const { board: merged, summary } = mergeKitIntoBoard(board, kit, {
          overwriteExistingIds: body.overwriteExistingIds === true,
        });
        if (typeof persistBoardFull === "function") await persistBoardFull(targetBoardId, merged);
        platformService.onBoardRoomsChanged(targetBoardId);
        sendJson(res, 200, { ok: true, summary, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      return false;
    } catch (err) {
      sendJson(res, err?.statusCode || 500, { error: err?.message || "Wargame route error." });
      return true;
    }
  };
}
