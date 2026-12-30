// Dedicated HTTP route handler for `/api/platform/*` (Steps 1-5).
// Mirrors xeno-ai-routes.mjs conventions and same-origin protection.

import {
  createBlankPlatformBoard,
  normalizeTableShape,
  PHYSICAL_SIZE_PRESETS,
} from "../app/lib/domain/platform-board.js";
import { HUD_PRESETS } from "../app/lib/domain/platform-hud.js";
import { DEFAULT_STAMP_TEMPLATES, CLIENT_ROLES } from "../app/lib/domain/spontaneous-tools.js";
import {
  BUILTIN_KITS,
  exportKitFromBoard,
  mergeKitIntoBoard,
} from "./platform-kits.mjs";
import {
  BATTLEMAP_SORT_OPTIONS,
  EXTERNAL_PORTAL_LINKS,
} from "../app/lib/domain/battlemap-library.js";
import {
  assertSafeRemoteUrl,
  createBattlemapLibraryService,
} from "./battlemap-library.mjs";
import path from "node:path";
import { createBattlemapSourcesService } from "./battlemap-sources.mjs";
import { detectAiHardware } from "./ai-hardware.mjs";
import { createAiLocalModelsManager } from "./ai-local-models.mjs";

export function createPlatformRouteHandler({
  platformService,
  extensionHost,
  extensionInstaller = null,
  builtinAddons = null,
  isLocalControlRequest = null,
  serverBootId = null,
  canRestartServer = null,
  restartServer = null,
  getActiveBoardId,
  getBoard,
  saveNewBoard,
  persistBoardFull,
  captureCameraSnapshot = null,
  getLatestCameraFrame = null,
  getCameraStatusSnapshot = null,
  getCameraCalibrationMap = null,
  getCameraStreamSettings = null,
  setCameraStreamSettings = null,
  saveBoardAssetDataUrl = null,
  updateBoardSurfaceImage = null,
  broadcastPreviewRuler = null,
  broadcastPreviewStamp = null,
  broadcastScalePreview = null,
  broadcastScanPattern = null,
  detectBaseObjects = null,
  getBaseModelStatus = null,
  battlemapsDir = null,
  battlemapLibrary = null,
  battlemapSources = null,
  readRawBody = null,
  parseJsonBody,
  sendJson,
}) {
  const bmLibrary = battlemapLibrary || (battlemapsDir ? createBattlemapLibraryService({ battlemapsDir }) : null);
  const bmSources = battlemapSources || (bmLibrary ? createBattlemapSourcesService({ libraryService: bmLibrary }) : null);
  const aiModelsRoot = process.env.TT_BEAMER_AI_MODELS_DIR
    ? path.resolve(process.env.TT_BEAMER_AI_MODELS_DIR)
    : path.resolve(process.cwd(), "config", "ai-models");
  const aiLocalModels = createAiLocalModelsManager({
    rootDir: process.cwd(),
    modelsRootDir: aiModelsRoot,
  });
  function requireSameOrigin(req, res) {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
      sendJson(res, 403, { error: "Cross-origin requests are not allowed." });
      return false;
    }
    return true;
  }

  async function handlePlatformRoute(req, res, routePath, searchParams) {
    if (!routePath.startsWith("/api/platform")) return false;

    try {
      const boardId = searchParams.get("boardId") || getActiveBoardId();

      // GET /api/platform/catalog — generic presets, stamp templates, roles, kits, extensions
      if (routePath === "/api/platform/catalog" && req.method === "GET") {
        sendJson(res, 200, {
          ok: true,
          physicalSizePresets: PHYSICAL_SIZE_PRESETS,
          hudPresets: Object.values(HUD_PRESETS).map(({ id, label }) => ({ id, label })),
          stampTemplates: DEFAULT_STAMP_TEMPLATES,
          clientRoles: CLIENT_ROLES,
          builtinKits: Object.entries(BUILTIN_KITS).map(([id, kit]) => ({
            id,
            name: kit.name,
            description: kit.description,
          })),
          extensions: extensionHost.list(),
          aiCapabilities: extensionHost.getAiCapabilities(),
        });
        return true;
      }

      // GET /api/platform/state — full live platform snapshot for active/requested board
      if (routePath === "/api/platform/state" && req.method === "GET") {
        sendJson(res, 200, {
          ok: true,
          snapshot: platformService.getSnapshot(boardId),
        });
        return true;
      }

      // PUT /api/platform/config — update board.platform (physicalSize, surface, layers, hud, rigPose, markerBindings)
      if (routePath === "/api/platform/config" && (req.method === "PUT" || req.method === "POST")) {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const patch = body.config ?? body;
        if (typeof body.hudPresetId === "string" && HUD_PRESETS[body.hudPresetId]) {
          const preset = HUD_PRESETS[body.hudPresetId];
          patch.hud = preset.config;
          patch.initialBoardState = { ...(patch.initialBoardState ?? {}), ...preset.initialBoardState };
        }
        const snapshot = await platformService.updateConfig(targetBoardId, patch, { replace: body.replace === true });
        sendJson(res, 200, { ok: true, snapshot });
        return true;
      }

      // PATCH /api/platform/state — patch synchronized boardState (counters, phases, timers, cards, etc.)
      if (routePath === "/api/platform/state" && (req.method === "PATCH" || req.method === "POST")) {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const result = platformService.patchBoardState(targetBoardId, body.patch ?? body, { reset: body.reset === true });
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      // POST /api/platform/layers — switch active layer preset or individual layer overrides
      if (routePath === "/api/platform/layers" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const snapshot = platformService.setLayerState(targetBoardId, body);
        sendJson(res, 200, { ok: true, snapshot });
        return true;
      }

      // POST /api/platform/tools/ruler & DELETE
      if (routePath === "/api/platform/tools/ruler") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
          const targetBoardId = body.boardId || boardId;
          if (req.method === "POST") {
            const ruler = platformService.upsertRuler(targetBoardId, body.ruler ?? body);
            if (!ruler) { sendJson(res, 400, { error: "Invalid ruler payload." }); return true; }
            const los = ruler.checkLoS ? platformService.checkLineOfSight(targetBoardId, ruler.start, ruler.end) : null;
            sendJson(res, 200, { ok: true, ruler, ...(los ? { los } : {}) });
            return true;
          }
          if (req.method === "DELETE") {
            const snapshot = platformService.removeRuler(targetBoardId, body);
            sendJson(res, 200, { ok: true, snapshot });
            return true;
          }
        }

      // POST /api/platform/tools/ruler/preview — zero-disk live drag preview relay to /output/
      if (routePath === "/api/platform/tools/ruler/preview" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        broadcastPreviewRuler?.(targetBoardId, body.ruler ?? null);
        res.writeHead(204).end();
        return true;
      }

      // POST /api/platform/tools/stamp/preview — zero-disk live drag preview relay to /output/
      if (routePath === "/api/platform/tools/stamp/preview" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        broadcastPreviewStamp?.(targetBoardId, body.stamp ?? null);
        res.writeHead(204).end();
        return true;
      }

      // POST /api/platform/tools/stamp & DELETE
      if (routePath === "/api/platform/tools/stamp") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        if (req.method === "POST") {
          const stamp = platformService.upsertStamp(targetBoardId, body.stamp ?? body);
          if (!stamp) { sendJson(res, 400, { error: "Invalid stamp payload." }); return true; }
          sendJson(res, 200, { ok: true, stamp });
          return true;
        }
        if (req.method === "DELETE") {
          const snapshot = platformService.removeStamp(targetBoardId, body);
          sendJson(res, 200, { ok: true, snapshot });
          return true;
        }
      }

      // POST /api/platform/tools/object-state — cycle or set state on any stateful room/objective/stamp
      if (routePath === "/api/platform/tools/object-state" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const result = await platformService.setObjectState(targetBoardId, body);
        if (!result) { sendJson(res, 404, { error: "Stateful object or requested state not found." }); return true; }
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      // POST /api/platform/tools/highlights
      if (routePath === "/api/platform/tools/highlights" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const highlights = platformService.setHighlights(targetBoardId, body.highlights ?? [], { append: body.append === true });
        sendJson(res, 200, { ok: true, highlights });
        return true;
      }

      // GET /api/platform/vision/base-model-status — status of local Base-Only ONNX model
      if (routePath === "/api/platform/vision/base-model-status" && req.method === "GET") {
        const st = typeof getBaseModelStatus === "function" ? getBaseModelStatus() : { available: false, running: false };
        sendJson(res, 200, { ok: true, ...st });
        return true;
      }

      // POST /api/platform/vision/detect-bases — run Photometric Object Masker (on Battlemap) or Base-AI ONNX
      if (routePath === "/api/platform/vision/detect-bases" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4 * 1024 * 1024 });
        const targetBoardId = body.boardId || boardId;
        if (typeof detectBaseObjects !== "function") {
          sendJson(res, 200, { ok: true, available: false, detections: [] });
          return true;
        }
        const result = await detectBaseObjects(targetBoardId, {
          conf: Number.isFinite(Number(body.conf)) ? Number(body.conf) : undefined,
          battlemapBase64: typeof body.battlemapBase64 === "string" ? body.battlemapBase64 : undefined,
          battlemapKey: typeof body.battlemapKey === "string" ? body.battlemapKey : undefined,
          sceneStaticKey: typeof body.sceneStaticKey === "string" ? body.sceneStaticKey : undefined,
          isAnimated: body.isAnimated === true,
          mode: typeof body.mode === "string" ? body.mode : undefined,
          force: body.force === true,
        });
        sendJson(res, 200, result);
        return true;
      }

      // GET /api/platform/camera/calibration-map — expose calibrated board->projector->camera mesh for live rectification
      if (routePath === "/api/platform/camera/calibration-map" && req.method === "GET") {
        const map = typeof getCameraCalibrationMap === "function" ? getCameraCalibrationMap(boardId) : null;
        const frame = typeof getLatestCameraFrame === "function" ? getLatestCameraFrame() : null;
        const stream = typeof getCameraStreamSettings === "function" ? getCameraStreamSettings() : null;
        const snapCfg = platformService?.getSnapshot?.(boardId)?.config ?? null;
        const rawAspect = Number(snapCfg?.surface?.tableShape?.aspectRatio);
        const aspectRatio = Number.isFinite(rawAspect) && rawAspect > 0.25 && rawAspect < 4.5 ? rawAspect : null;
        sendJson(res, 200, {
          ok: true,
          boardId,
          available: Boolean(map?.grid && Array.isArray(map?.surface) && map.surface.length > 0),
          cameraStreaming: Boolean(frame?.jpeg?.length),
          frameSequence: Number(frame?.sequence) || 0,
          targetFps: stream?.targetFps ?? 10,
          streamFps: stream?.streamFps ?? null,
          aspectRatio,
          grid: map?.grid ?? null,
          surface: map?.surface ?? null,
          profileId: map?.profileId ?? null,
        });
        return true;
      }

      // GET /api/platform/camera/stream-settings — read active live camera target & measured FPS
      if (routePath === "/api/platform/camera/stream-settings" && req.method === "GET") {
        const stream = typeof getCameraStreamSettings === "function" ? getCameraStreamSettings() : null;
        sendJson(res, 200, {
          ok: true,
          targetFps: stream?.targetFps ?? 10,
          streamFps: stream?.streamFps ?? null,
          highResMode: Boolean(stream?.highResMode),
        });
        return true;
      }

      // PUT /api/platform/camera/stream-settings — adjust live camera target FPS (pushed dynamically to Pi!)
      if (routePath === "/api/platform/camera/stream-settings" && req.method === "PUT") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const fps = Math.max(1, Math.min(30, Math.round(Number(body.fps) || 10)));
        const updated = typeof setCameraStreamSettings === "function"
          ? setCameraStreamSettings({ fps })
          : { targetFps: fps };
        sendJson(res, 200, { ok: true, ...updated });
        return true;
      }

      // POST /api/platform/scan/pattern — flash active dark/bright/structured-light test pattern on /output/
      if (routePath === "/api/platform/scan/pattern" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const rawMode = body.mode;
        const allowed = new Set(["dark", "bright", "stripes", "checker"]);
        const mode = typeof rawMode === "string" && allowed.has(rawMode) ? rawMode : null;
        const map = mode && typeof getCameraCalibrationMap === "function" ? getCameraCalibrationMap(targetBoardId) : null;
        const outputClients = typeof broadcastScanPattern === "function"
          ? broadcastScanPattern(targetBoardId, mode ? {
            id: `scan-${Date.now().toString(36)}`,
            step: Number(body.step) || 1,
            scanMode: mode,
            boardId: targetBoardId,
            grid: map?.grid ?? null,
            cols: Number(body.cols) || 16,
            rows: Number(body.rows) || 10,
          } : null)
          : 0;
        const frame = typeof getLatestCameraFrame === "function" ? getLatestCameraFrame() : null;
        sendJson(res, 200, {
          ok: true,
          mode,
          outputClients,
          frameSequence: Number(frame?.sequence) || 0,
        });
        return true;
      }

      // GET /api/platform/camera/latest-frame — serve latest live board camera JPEG (supports ?after=<seq>&timeout=<ms>)
      if (routePath === "/api/platform/camera/latest-frame" && req.method === "GET") {
        const afterSeq = Math.max(0, Number(searchParams.get("after")) || 0);
        const waitMs = Math.max(0, Math.min(2800, Number(searchParams.get("timeout")) || 0));
        let frame = typeof getLatestCameraFrame === "function" ? getLatestCameraFrame() : null;
        if (afterSeq > 0 && waitMs > 0) {
          const deadline = Date.now() + waitMs;
          while ((!frame?.jpeg?.length || (Number(frame?.sequence) || 0) <= afterSeq) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 45));
            frame = typeof getLatestCameraFrame === "function" ? getLatestCameraFrame() : null;
          }
        }
        if (!frame?.jpeg?.length) {
          if (searchParams.get("poll") === "1") {
            const camSnap = typeof getCameraStatusSnapshot === "function" ? getCameraStatusSnapshot() : null;
            res.writeHead(204, {
              "Cache-Control": "no-store",
              "X-Camera-Sequence": "0",
              ...(camSnap?.healing ? { "X-Camera-Healing": "1" } : {}),
            }).end();
            return true;
          }
          sendJson(res, 503, { error: "No live camera frame available right now." });
          return true;
        }
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Cache-Control": "no-store",
          "Content-Length": frame.jpeg.length,
          "X-Camera-Sequence": String(Number(frame.sequence) || 0),
          ...(frame.width ? { "X-Camera-Width": String(frame.width) } : {}),
          ...(frame.height ? { "X-Camera-Height": String(frame.height) } : {}),
          ...(frame.receivedAt ? { "X-Camera-Received-At": String(frame.receivedAt) } : {}),
        });
        res.end(frame.jpeg);
        return true;
      }

      // POST /api/platform/objects/terrain/scan — replace/update camera-scanned 3D terrain footprints & sync occlusion masks
      if (routePath === "/api/platform/objects/terrain/scan" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 12 * 1024 * 1024 });
        const targetBoardId = body.boardId || boardId;
        let terrainRefSrc;
        if (typeof body.terrainRefDataUrl === "string" && body.terrainRefDataUrl.startsWith("data:image/") && typeof saveBoardAssetDataUrl === "function") {
          terrainRefSrc = await saveBoardAssetDataUrl(`${targetBoardId}-terrain-ref`, body.terrainRefDataUrl);
        } else if (body.captureTerrainRef === true && typeof captureCameraSnapshot === "function") {
          terrainRefSrc = await captureCameraSnapshot(`${targetBoardId}-terrain-ref`);
        }
        const snapshot = platformService.setTerrainObjects(targetBoardId, body.terrainObjects ?? [], {
          replaceScanned: body.replaceScanned !== false,
          ...(terrainRefSrc ? { terrainRefSrc } : {}),
        });
        sendJson(res, 200, { ok: true, snapshot });
        return true;
      }

      // POST / PATCH / DELETE /api/platform/objects/terrain — add, edit, or delete individual terrain objects
      if (routePath === "/api/platform/objects/terrain") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        if (req.method === "POST" || req.method === "PATCH") {
          const terrain = platformService.upsertTerrainObject(targetBoardId, body.terrain ?? body);
          if (!terrain) { sendJson(res, 400, { error: "Invalid terrain object payload." }); return true; }
          sendJson(res, 200, { ok: true, terrain, snapshot: platformService.getSnapshot(targetBoardId) });
          return true;
        }
        if (req.method === "DELETE") {
          const snapshot = platformService.removeTerrainObject(targetBoardId, body);
          sendJson(res, 200, { ok: true, snapshot });
          return true;
        }
      }

      // POST /api/platform/objects/figures/sync — sync camera-tracked figures (preserving team/name + Ghost Memory)
      if (routePath === "/api/platform/objects/figures/sync" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const snapshot = platformService.syncFigureObjects(targetBoardId, body.figureObjects ?? []);
        sendJson(res, 200, { ok: true, snapshot });
        return true;
      }

      // POST /api/platform/objects/figures/auto-tag — auto-classify untagged neutral figures using learned Team Prototypes
      if (routePath === "/api/platform/objects/figures/auto-tag" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const result = platformService.autoTagSimilarFigures(targetBoardId);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      // POST / PATCH / DELETE /api/platform/objects/figures — add, edit, move, rotate, tag, or remove figures
      if (routePath === "/api/platform/objects/figures") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        if (req.method === "POST" || req.method === "PATCH") {
          const figure = platformService.upsertFigureObject(targetBoardId, body.figure ?? body);
          if (!figure) { sendJson(res, 400, { error: "Invalid figure object payload." }); return true; }
          sendJson(res, 200, { ok: true, figure, snapshot: platformService.getSnapshot(targetBoardId) });
          return true;
        }
        if (req.method === "DELETE") {
          const snapshot = platformService.removeFigureObject(targetBoardId, body);
          sendJson(res, 200, { ok: true, snapshot });
          return true;
        }
      }

      // POST /api/platform/objects/los — evaluate & project live Figure A -> Figure B Line of Sight & Cover
      if (routePath === "/api/platform/objects/los" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const result = platformService.setFigureLineOfSight(targetBoardId, body);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      // POST /api/platform/objects/screen — toggle 9" Deep-Strike / Reserve Screening around all figures of a team
      if (routePath === "/api/platform/objects/screen" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const snapshot = platformService.setTeamScreen(targetBoardId, body);
        sendJson(res, 200, { ok: true, snapshot });
        return true;
      }

      // POST /api/platform/objects/fx — trigger animated shot / laser / explosion / flamer cone
      if (routePath === "/api/platform/objects/fx" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const fx = platformService.triggerTacticalFx(targetBoardId, body);
        if (!fx) { sendJson(res, 400, { error: "Invalid tactical FX payload." }); return true; }
        sendJson(res, 200, { ok: true, fx, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      // POST /api/platform/tools/los — 2D footprint Line-of-Sight check
      if (routePath === "/api/platform/tools/los" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const los = platformService.checkLineOfSight(targetBoardId, body.start, body.end);
        sendJson(res, 200, { ok: true, los });
        return true;
      }

      // POST /api/platform/occlusion/calibrate-pose — 2-point height reference 3D rig pose solver
      if (routePath === "/api/platform/occlusion/calibrate-pose" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const result = await platformService.calibrateRigPose(targetBoardId, body);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      // POST /api/platform/occlusion/compute — recompute 2.5D shadows & blind spots (+ Shadow Advisor)
      if (routePath === "/api/platform/occlusion/compute" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const result = platformService.computeOcclusion(targetBoardId, body);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      // POST /api/platform/occlusion/scan & DELETE — apply or clear 3D Structured-Light scan mask
      if (routePath === "/api/platform/occlusion/scan") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        if (req.method === "DELETE") {
          const snapshot = platformService.clearScannedMask(targetBoardId);
          sendJson(res, 200, { ok: true, snapshot });
          return true;
        }
        if (req.method === "POST") {
          const scannedMask = platformService.applyStructuredLightScan(targetBoardId, body);
          sendJson(res, 200, { ok: true, scannedMask });
          return true;
        }
      }

      // POST /api/platform/vision/markers — ingest ArUco / fiducial detections (single or multi-camera)
      if (routePath === "/api/platform/vision/markers" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const result = platformService.ingestMarkerObservations(targetBoardId, body);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      // POST /api/platform/vision/markers/override — manual move or confirm-remove for Ghost Memory
      if (routePath === "/api/platform/vision/markers/override" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const tracked = platformService.manualOverrideMarker(targetBoardId, body);
        sendJson(res, 200, { ok: true, tracked });
        return true;
      }

      // POST /api/platform/boards/create — create a new blank / physical-scale board (no image required!)
      if (routePath === "/api/platform/boards/create" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const preset = body.presetId ? PHYSICAL_SIZE_PRESETS.find(p => p.id === body.presetId) : null;
        let board = createBlankPlatformBoard({
          boardId: body.boardId,
          name: body.name || preset?.label || "Custom Tabletop",
          gameCategory: body.gameCategory || "wargame",
          features: body.features ?? null,
          width: body.width ?? preset?.width ?? 44,
          height: body.height ?? preset?.height ?? 30,
          unit: body.unit ?? preset?.unit ?? "in",
          presetId: preset?.id ?? null,
          matContrast: body.matContrast ?? "dark",
          gridKind: body.gridKind ?? "square",
          gridEnabled: body.gridEnabled === true,
          tableShapeFitMode: body.tableShapeFitMode ?? "table-shape",
          hud: body.hudPresetId && HUD_PRESETS[body.hudPresetId] ? HUD_PRESETS[body.hudPresetId].config : null,
        });
        if (body.kitId && BUILTIN_KITS[body.kitId]) {
          board = mergeKitIntoBoard(board, BUILTIN_KITS[body.kitId]).board;
        }
        if (body.hudPresetId && HUD_PRESETS[body.hudPresetId]) {
          board.platform.initialBoardState = {
            ...(board.platform.initialBoardState ?? {}),
            ...HUD_PRESETS[body.hudPresetId].initialBoardState,
          };
        }
        const saved = await saveNewBoard(board);
        sendJson(res, 201, { ok: true, board: saved });
        return true;
      }

      // POST /api/platform/surface/snapshot — "Scan My Table": capture live camera photo as board background
      if (routePath === "/api/platform/surface/snapshot" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        if (typeof captureCameraSnapshot !== "function") {
          sendJson(res, 503, { error: "Camera snapshot capture is not available." });
          return true;
        }
        const snapshotSrc = await captureCameraSnapshot(targetBoardId);
        if (!snapshotSrc) {
          sendJson(res, 503, { error: "No live camera frame available right now." });
          return true;
        }
        const snapshot = await platformService.updateConfig(targetBoardId, {
          surface: { backgroundMode: "camera-snapshot", snapshotSrc },
        });
        sendJson(res, 200, { ok: true, snapshotSrc, snapshot });
        return true;
      }

      // POST /api/platform/rig-scale/preview — live standalone cyan Measure Bar projection on /output/
      if (routePath === "/api/platform/rig-scale/preview" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        broadcastScalePreview?.(targetBoardId, body.scaleCheck ?? null);
        res.writeHead(204).end();
        return true;
      }

      // GET / PUT /api/platform/rig-scale — read or persist global projector physical scale across all tables
      if (routePath === "/api/platform/rig-scale") {
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, rigScale: platformService.getGlobalRigScale() });
          return true;
        }
        if (req.method === "PUT" || req.method === "POST") {
          if (!requireSameOrigin(req, res)) return true;
          const body = await parseJsonBody(req);
          const rigScale = platformService.setGlobalRigScale(
            body.rigScale === null ? null : (body.rigScale ?? body),
            body.boardId || boardId,
          );
          sendJson(res, 200, { ok: true, rigScale });
          return true;
        }
      }

      // POST /api/platform/table-calibration/apply — persist rectified table photo, detected shape/contour & aspect
      if (routePath === "/api/platform/table-calibration/apply" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 12 * 1024 * 1024 });
        const targetBoardId = body.boardId || boardId;
        const board = getBoard(targetBoardId);
        if (!board) {
          sendJson(res, 404, { error: `Board '${targetBoardId}' not found.` });
          return true;
        }
        const tableShape = normalizeTableShape(body.tableShape);
        let imageUpdate = null;
        if (typeof body.imageDataUrl === "string" && body.imageDataUrl.trim() && typeof updateBoardSurfaceImage === "function") {
          imageUpdate = await updateBoardSurfaceImage(targetBoardId, {
            dataUrl: body.imageDataUrl,
            width: body.imageWidth,
            height: body.imageHeight,
          });
        }
        const prevCfg = platformService.getSnapshot(targetBoardId)?.config ?? null;
        const prevSize = prevCfg?.physicalSize ?? null;
        let nextPhysicalSize;
        if (body.physicalSize && typeof body.physicalSize === "object") {
          const pw = Number(body.physicalSize.width);
          const ph = Number(body.physicalSize.height);
          const pUnit = ["in", "cm", "mm"].includes(body.physicalSize.unit)
            ? body.physicalSize.unit
            : (prevSize?.unit || "in");
          if (Number.isFinite(pw) && pw >= 1 && pw <= 5000 && Number.isFinite(ph) && ph >= 1 && ph <= 5000) {
            nextPhysicalSize = {
              width: Number(pw.toFixed(2)),
              height: Number(ph.toFixed(2)),
              unit: pUnit,
            };
          }
        }
        if (!nextPhysicalSize && body.syncAspectHeight !== false && prevSize && tableShape.aspectRatio && tableShape.aspectRatio > 0.2) {
          nextPhysicalSize = {
            ...prevSize,
            height: Number(Math.max(1, prevSize.width / tableShape.aspectRatio).toFixed(1)),
          };
        }
        const patch = {
          surface: {
            ...(prevCfg?.surface ?? {}),
            backgroundMode: imageUpdate ? "camera-snapshot" : (prevCfg?.surface?.backgroundMode ?? "blank"),
            ...(imageUpdate?.imageSrc ? { snapshotSrc: imageUpdate.imageSrc } : {}),
            tableShape,
          },
          ...(nextPhysicalSize ? { physicalSize: nextPhysicalSize } : {}),
        };
        let savedRigScale = platformService.getGlobalRigScale();
        if (body.globalRigScale && typeof body.globalRigScale === "object") {
          savedRigScale = platformService.setGlobalRigScale({
            ...body.globalRigScale,
            sourceBoardId: targetBoardId,
          });
        }
        const snapshot = await platformService.updateConfig(targetBoardId, patch);
        sendJson(res, 200, {
          ok: true,
          tableShape,
          ...(savedRigScale ? { rigScale: savedRigScale } : {}),
          ...(imageUpdate ? { image: imageUpdate } : {}),
          snapshot,
        });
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
        sendJson(res, 200, { ok: true, job: aiLocalModels.getInpaintJobStatus() });
        return true;
      }

      // POST /api/platform/battlemaps/inpaint/cancel — cancel running local AI battlemap edit
      if (routePath === "/api/platform/battlemaps/inpaint/cancel" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        sendJson(res, 200, aiLocalModels.cancelInpaintJob());
        return true;
      }

      // POST /api/platform/battlemaps/inpaint — run local AI mask inpainting (Rectangle or Brush) & save result as new version!
      if (routePath === "/api/platform/battlemaps/inpaint" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary) { sendJson(res, 503, { error: "Battlemap library storage is unavailable." }); return true; }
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
        sendJson(res, 200, { ok: true, job: aiLocalModels.getInpaintJobStatus() });
        return true;
      }

      // POST /api/platform/battlemaps/generate/cancel — cancel running local AI battlemap generation
      if (routePath === "/api/platform/battlemaps/generate/cancel" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        sendJson(res, 200, aiLocalModels.cancelInpaintJob());
        return true;
      }

      // POST /api/platform/battlemaps/generate — generate a brand-new battlemap purely from a text prompt!
      if (routePath === "/api/platform/battlemaps/generate" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary) { sendJson(res, 503, { error: "Battlemap library storage is unavailable." }); return true; }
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
        sendJson(res, 200, { ok: true, job: aiLocalModels.getAnimateJobStatus() });
        return true;
      }

      // POST /api/platform/battlemaps/animate/cancel — cancel running local AI battlemap animation
      if (routePath === "/api/platform/battlemaps/animate/cancel" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        sendJson(res, 200, aiLocalModels.cancelAnimateJob());
        return true;
      }

      // POST /api/platform/battlemaps/animate — animate a static image battlemap into a seamless looping MP4 version!
      if (routePath === "/api/platform/battlemaps/animate" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (!bmLibrary) { sendJson(res, 503, { error: "Battlemap library storage is unavailable." }); return true; }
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

      // PUT /api/platform/fog — toggle or update VTT Fog of War shroud & reveal/hide operations
      if (routePath === "/api/platform/fog" && (req.method === "PUT" || req.method === "POST")) {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const fogOfWar = platformService.setFogOfWar(targetBoardId, body.fogOfWar ?? body);
        sendJson(res, 200, { ok: true, fogOfWar, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      // PUT /api/platform/deployment — set 1-click deployment guide preset
      if (routePath === "/api/platform/deployment" && req.method === "PUT") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const deploymentPreset = platformService.setDeploymentPreset(targetBoardId, body.preset ?? body.deploymentPreset ?? "none");
        sendJson(res, 200, { ok: true, deploymentPreset, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      // POST /api/platform/bases/sync — update anonymous detected miniature bases (no identities/names!)
      if (routePath === "/api/platform/bases/sync" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const detectedBases = platformService.setDetectedBases(targetBoardId, body.bases ?? body.detectedBases ?? [], {
          fromLiveScan: body.fromLiveScan === true,
        });
        sendJson(res, 200, { ok: true, detectedBases, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      // PUT /api/platform/bases/options — toggle snap-to-bases, battlemap blackout mask & padding
      if (routePath === "/api/platform/bases/options" && req.method === "PUT") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const baseDetectionOptions = platformService.setBaseDetectionOptions(targetBoardId, body.options ?? body);
        sendJson(res, 200, { ok: true, baseDetectionOptions, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      // GET /api/platform/ai/provider-status — safe masked summary of active AI model provider for add-ons & UI
      if (routePath === "/api/platform/ai/provider-status" && req.method === "GET") {
        const status = await extensionHost.getAiProviderStatus();
        const localClient = typeof isLocalControlRequest === "function" ? Boolean(isLocalControlRequest(req)) : false;
        sendJson(res, 200, { ok: true, status, localClient });
        return true;
      }

      // POST /api/platform/ai/test — quick verification ping against the configured AI provider (localhost only)
      if (routePath === "/api/platform/ai/test" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (typeof isLocalControlRequest !== "function" || !isLocalControlRequest(req)) {
          sendJson(res, 403, { error: "Open the dashboard on the TableTop Beamer PC to test AI providers." });
          return true;
        }
        const result = await extensionHost.testAiConnection();
        sendJson(res, result?.ok ? 200 : 400, result);
        return true;
      }

      // GET /api/platform/ai/hardware — probe server GPU & VRAM across NVIDIA/AMD/Intel/Apple for local AI model gating
      if (routePath === "/api/platform/ai/hardware" && req.method === "GET") {
        const forceRefresh = searchParams.get("refresh") === "1" || searchParams.get("refresh") === "true";
        const hardware = await detectAiHardware({ forceRefresh });
        sendJson(res, 200, { ok: true, hardware });
        return true;
      }

      // GET /api/platform/ai/models/status — live install status & progress for local Battlemap AI models
      if (routePath === "/api/platform/ai/models/status" && req.method === "GET") {
        sendJson(res, 200, { ok: true, status: aiLocalModels.getStatus() });
        return true;
      }

      // POST /api/platform/ai/models/install — trigger on-demand install + weight download with progress tracking
      if (routePath === "/api/platform/ai/models/install" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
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
        sendJson(res, 200, aiLocalModels.cancelInstall());
        return true;
      }

      // DELETE /api/platform/ai/models — remove locally downloaded model weights to free disk space
      if (routePath === "/api/platform/ai/models" && req.method === "DELETE") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const result = aiLocalModels.removeModel(body.modelId || searchParams.get("modelId") || "");
        if (!result.ok) {
          sendJson(res, result.statusCode || 400, { ok: false, error: result.error });
          return true;
        }
        sendJson(res, 200, result);
        return true;
      }

      // POST /api/platform/tts/speak — synthesize/speak short game narration via TableTop Beamer's TTS engine
      if (routePath === "/api/platform/tts/speak" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const text = typeof body?.text === "string" ? body.text.trim().slice(0, 600) : "";
        if (!text) {
          sendJson(res, 400, { ok: false, error: "text is required" });
          return true;
        }
        const result = typeof extensionHost?.speak === "function"
          ? await extensionHost.speak({
            text,
            language: typeof body.language === "string" ? body.language : null,
            voiceModel: typeof body.voiceModel === "string" ? body.voiceModel : null,
            voiceProfile: typeof body.voiceProfile === "string" ? body.voiceProfile : null,
          })
          : { ok: false, text, synthesized: false };
        sendJson(res, 200, result);
        return true;
      }

      // POST /api/platform/tools/ping — flash a pulsing 3s spotlight ping on the projector & dashboard
      if (routePath === "/api/platform/tools/ping" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const ping = platformService.triggerPing(targetBoardId, body);
        sendJson(res, 200, { ok: true, ping, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      // DELETE /api/platform/rooms — remove a board room / parametric objective marker (e.g. OBJ C)
      if (routePath === "/api/platform/rooms" && req.method === "DELETE") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const removed = await platformService.removeBoardRoom(targetBoardId, body.id || body.roomId);
        sendJson(res, 200, { ok: true, removed, snapshot: platformService.getSnapshot(targetBoardId) });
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
        await persistBoardFull(targetBoardId, merged);
        platformService.onBoardRoomsChanged(targetBoardId);
        sendJson(res, 200, { ok: true, summary, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      // GET /api/platform/extensions, POST /api/platform/extensions/:id/{install,uninstall,action}, POST /api/platform/extensions/restart
      if (routePath === "/api/platform/extensions" && req.method === "GET") {
        await builtinAddons?.ensureDiscovered?.();
        await extensionHost.ensureDiscovered?.();
        // Never block startup or dashboard loading on GitHub reachability:
        // trigger background check (coalesced & TTL-cached) and respond immediately.
        if (searchParams.get("check") === "1" && extensionInstaller?.triggerBackgroundUpdateCheck) {
          extensionInstaller.triggerBackgroundUpdateCheck();
        }
        const catalogAvailable = extensionInstaller ? await extensionInstaller.getAvailable() : [];
        const catalogIds = new Set(catalogAvailable.map(e => e.id));
        const builtinPackages = builtinAddons?.listBoardPackageMetas?.() || [];
        const builtinSdkBoards = extensionHost.list()
          .filter(ext => ext?.builtin && (ext.board || (Array.isArray(ext.boards) && ext.boards.length > 0)) && !catalogIds.has(ext.id))
          .map(ext => ({
            id: ext.id,
            kind: "sdk",
            builtin: true,
            installed: true,
            managed: false,
            developerFolder: false,
            update: false,
            restartRequired: false,
            requiresRestartOnUpdate: false,
            version: ext.version || "1.0.0",
            installedVersion: ext.version || "1.0.0",
            name: ext.name || ext.id,
            label: ext.name || ext.id,
            description: ext.description || "",
            boardId: ext.board?.id || null,
            boardName: ext.board?.name || ext.name || ext.id,
            boards: Array.isArray(ext.boards) ? ext.boards.map(b => ({ id: b.id, name: b.name })) : (ext.board ? [{ id: ext.board.id, name: ext.board.name }] : []),
            models: Array.isArray(ext.models) ? ext.models : [],
            missingRequiredModels: 0,
          }));
        const available = [
          ...catalogAvailable,
          ...builtinPackages.filter(e => !catalogIds.has(e.id)),
          ...builtinSdkBoards,
        ];
        const activeProgress = extensionInstaller?.getActiveProgress?.() || null;
        const checkingUpdates = Boolean(extensionInstaller?.isCheckingUpdates?.());
        const localClient = typeof isLocalControlRequest === "function" ? Boolean(isLocalControlRequest(req)) : false;
        const activeBoardId = typeof getActiveBoardId === "function" ? (getActiveBoardId() || null) : null;
        const canRestart = Boolean(localClient && typeof canRestartServer === "function" && canRestartServer());
        sendJson(res, 200, {
          ok: true,
          sdkVersion: extensionHost?.sdkVersion || null,
          extensions: extensionHost.list(),
          available,
          activeProgress,
          checkingUpdates,
          localClient,
          canRestart,
          bootId: serverBootId || null,
          activeBoardId,
        });
        return true;
      }
      if (routePath === "/api/platform/extensions/check-updates" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (!extensionInstaller?.checkForUpdates) {
          sendJson(res, 503, { error: "Add-on update checker is unavailable." });
          return true;
        }
        const body = await parseJsonBody(req).catch(() => ({}));
        const ids = Array.isArray(body?.ids) ? body.ids : null;
        const result = await extensionInstaller.checkForUpdates({ ids, force: true });
        sendJson(res, 200, {
          ok: true,
          checked: result.checked,
          failed: result.failed || 0,
          updatesAvailable: result.updatesAvailable,
          results: result.results,
          extensions: extensionHost.list(),
          available: result.available,
        });
        return true;
      }
      if (routePath === "/api/platform/extensions/restart" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (typeof isLocalControlRequest !== "function" || !isLocalControlRequest(req)) {
          sendJson(res, 403, { error: "Open the dashboard on the TableTop Beamer PC to restart." });
          return true;
        }
        if (typeof canRestartServer !== "function" || !canRestartServer() || typeof restartServer !== "function") {
          sendJson(res, 409, { error: "Automatic restart requires launching TableTop Beamer with its start script." });
          return true;
        }
        req.resume();
        sendJson(res, 202, { ok: true, restarting: true, bootId: serverBootId || null });
        restartServer();
        return true;
      }
      if (routePath === "/api/platform/extensions/browse-folder" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (typeof isLocalControlRequest !== "function" || !isLocalControlRequest(req)) {
          sendJson(res, 403, { error: "Open the dashboard on the TableTop Beamer PC to browse local folders." });
          return true;
        }
        if (!extensionInstaller?.pickLocalFolderDialog) {
          sendJson(res, 503, { error: "Folder browser is unavailable." });
          return true;
        }
        req.resume();
        const result = await extensionInstaller.pickLocalFolderDialog();
        sendJson(res, 200, result);
        return true;
      }
      if (routePath === "/api/platform/extensions/local-git-info" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (typeof isLocalControlRequest !== "function" || !isLocalControlRequest(req)) {
          sendJson(res, 403, { error: "Open the dashboard on the TableTop Beamer PC to inspect local Git folders." });
          return true;
        }
        if (!extensionInstaller?.inspectLocalGitRepo) {
          sendJson(res, 503, { error: "Local Git inspector is unavailable." });
          return true;
        }
        const body = await parseJsonBody(req);
        const info = await extensionInstaller.inspectLocalGitRepo(body?.path ?? body?.folderPath ?? "");
        sendJson(res, 200, info);
        return true;
      }
      if (routePath === "/api/platform/extensions/local-folder" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (typeof isLocalControlRequest !== "function" || !isLocalControlRequest(req)) {
          sendJson(res, 403, { error: "Open the dashboard on the TableTop Beamer PC to add local add-on folders." });
          return true;
        }
        if (!extensionInstaller?.addLocalFolder) {
          sendJson(res, 503, { error: "Local folder installer is unavailable." });
          return true;
        }
        const body = await parseJsonBody(req);
        const result = await extensionInstaller.addLocalFolder({
          folderPath: body?.path ?? body?.folderPath ?? "",
          branch: body?.branch ?? body?.ref ?? "",
        });
        const available = await extensionInstaller.getAvailable();
        sendJson(res, 200, { ok: true, ...result, extensions: extensionHost.list(), available });
        return true;
      }
      if (routePath === "/api/platform/extensions/custom" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (typeof isLocalControlRequest !== "function" || !isLocalControlRequest(req)) {
          sendJson(res, 403, { error: "Open the dashboard on the TableTop Beamer PC to add custom add-ons." });
          return true;
        }
        if (!extensionInstaller?.addCustomFromGithub) {
          sendJson(res, 503, { error: "Add-on installer is unavailable." });
          return true;
        }
        const body = await parseJsonBody(req);
        const result = await extensionInstaller.addCustomFromGithub({
          url: body?.url ?? body?.repository ?? "",
          ref: body?.ref ?? "",
          installNow: body?.install !== false,
        });
        const available = await extensionInstaller.getAvailable();
        sendJson(res, 200, { ok: true, ...result, extensions: extensionHost.list(), available });
        return true;
      }
      const modelsDownloadMatch = /^\/api\/platform\/extensions\/([a-z0-9][a-z0-9-]{0,63})\/models\/download$/.exec(routePath);
      if (modelsDownloadMatch && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (typeof isLocalControlRequest !== "function" || !isLocalControlRequest(req)) {
          sendJson(res, 403, { error: "Open the dashboard on the TableTop Beamer PC to download add-on models." });
          return true;
        }
        if (!extensionInstaller?.downloadModels) {
          sendJson(res, 503, { error: "Add-on model downloader is unavailable." });
          return true;
        }
        const [, extId] = modelsDownloadMatch;
        const body = await parseJsonBody(req).catch(() => ({}));
        const result = await extensionInstaller.downloadModels(extId, {
          includeOptional: body?.includeOptional !== false,
        });
        const available = await extensionInstaller.getAvailable();
        sendJson(res, 200, { ok: true, ...result, extensions: extensionHost.list(), available });
        return true;
      }
      const installMatch = /^\/api\/platform\/extensions\/([a-z0-9][a-z0-9-]{0,63})\/(install|uninstall|refresh|forget)$/.exec(routePath);
      if (installMatch && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        if (typeof isLocalControlRequest !== "function" || !isLocalControlRequest(req)) {
          sendJson(res, 403, { error: "Open the dashboard on the TableTop Beamer PC to install or remove add-ons." });
          return true;
        }
        if (!extensionInstaller) {
          sendJson(res, 503, { error: "Add-on installer is unavailable." });
          return true;
        }
        const [, extId, op] = installMatch;
        const result = op === "install"
          ? await extensionInstaller.install(extId)
          : op === "uninstall"
            ? await extensionInstaller.uninstall(extId)
            : op === "refresh"
              ? await extensionInstaller.refreshCustom(extId)
              : await extensionInstaller.forgetCustom(extId);
        const available = await extensionInstaller.getAvailable();
        sendJson(res, 200, { ok: true, ...result, extensions: extensionHost.list(), available });
        return true;
      }
      const extMatch = /^\/api\/platform\/extensions\/([\w.-]+)\/action$/.exec(routePath);
      if (extMatch && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req);
        const targetBoardId = body.boardId || boardId;
        const result = await extensionHost.invoke(extMatch[1], body.action, body.payload ?? body, targetBoardId);
        sendJson(res, 200, { ok: true, result, snapshot: platformService.getSnapshot(targetBoardId) });
        return true;
      }

      sendJson(res, 404, { error: `Unknown platform route: ${routePath}` });
      return true;
    } catch (err) {
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
      sendJson(res, code, { error: err?.message || String(err) });
      return true;
    }
  }
  handlePlatformRoute.isAiModelInstalling = () => Boolean(aiLocalModels.isBusy?.() ?? aiLocalModels.getStatus()?.installing);
  return handlePlatformRoute;
}
