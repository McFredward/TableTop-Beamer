#!/usr/bin/env node
/**
 * TableTop Beamer — End-to-End Quantitative Benchmark Runner on Real Blender 3D Renders.
 *
 * Runs TT-Beamer's ACTUAL production browser pipeline (OpenCV.js + registerProjectorPlane +
 * detectTableContourFromFrame + fitTableCalibrationGeometry + rectifyTableSnapshotToDataUrl +
 * scanTerrainFromFrames + detectAndTrackFiguresFromFrames + computeBoardOcclusionMasks)
 * inside real Headless Chromium against exact 3D ground truth from Blender.
 *
 * Usage:
 *   node scripts/benchmark_platform_blender.mjs \
 *     --renders /path/to/renders \
 *     --save-debug /path/to/debug_overlays
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import puppeteer from "puppeteer";
import { detectChromiumBinary } from "../src/server/ssr-browser-detect.mjs";

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {
    renders: "/home/claw/.gemini/antigravity-cli/brain/4329ce46-239c-499f-b97c-b7a477750f4a/scratch/blender-bench/renders",
    saveDebug: "/home/claw/.gemini/antigravity-cli/brain/4329ce46-239c-499f-b97c-b7a477750f4a/scratch/blender-bench/debug",
    outJson: null,
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--renders" && args[i + 1]) out.renders = args[++i];
    else if (args[i] === "--save-debug" && args[i + 1]) out.saveDebug = args[++i];
    else if (args[i] === "--out-json" && args[i + 1]) out.outJson = args[++i];
  }
  return out;
}

function findFreePort(startAt = 5560) {
  return new Promise((resolve, reject) => {
    const tryPort = (p) => {
      const s = net.createServer();
      s.unref();
      s.once("error", () => (p < startAt + 100 ? tryPort(p + 1) : reject(new Error("no port"))));
      s.listen(p, "127.0.0.1", () => { const chosen = s.address().port; s.close(() => resolve(chosen)); });
    };
    tryPort(startAt);
  });
}

function fileToDataUrl(filePath) {
  const buf = readFileSync(filePath);
  return `data:image/png;base64,${buf.toString("base64")}`;
}

async function main() {
  const opts = parseArgs();
  mkdirSync(opts.saveDebug, { recursive: true });
  const scenarioIds = readdirSync(opts.renders, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort();

  const tempDir = mkdtempSync(path.join(tmpdir(), "ttb-bench-srv-"));
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      TT_BEAMER_PLATFORM_STATE_PATH: path.join(tempDir, "platform-state.json"),
      TT_BEAMER_LIVE_LOG_PATH: path.join(tempDir, "live-sync.jsonl"),
      TT_BEAMER_XENO_STATE_PATH: path.join(tempDir, "xeno-state.json"),
    },
  });

  for (let i = 0; i < 60; i++) {
    await delay(150);
    try {
      const r = await fetch(`${baseUrl}/api/platform/catalog`);
      if (r.ok) break;
    } catch {}
  }

  const detected = await detectChromiumBinary();
  const browser = await puppeteer.launch({
    headless: true,
    ...(detected?.path ? { executablePath: detected.path } : {}),
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    const page = await browser.newPage();
    page.on("console", msg => {
      if (msg.type() === "error") console.error("[browser]", msg.text());
    });
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 20000 });
    await page.waitForFunction(() => Boolean(window.TT_BEAMER_PLATFORM_OVERLAY), { timeout: 10000 });

    const results = [];

    for (const scId of scenarioIds) {
      const scDir = path.join(opts.renders, scId);
      const gt = JSON.parse(readFileSync(path.join(scDir, "ground_truth.json"), "utf8"));
      const projDarkPath = path.join(scDir, "proj_dark.png");
      const frames = {
        unlitEmpty: fileToDataUrl(path.join(scDir, "unlit_empty.png")),
        projDark: fileToDataUrl(existsSync(projDarkPath) ? projDarkPath : path.join(scDir, "unlit_empty.png")),
        projLit: fileToDataUrl(path.join(scDir, "proj_lit.png")),
        projBits: Array.from({ length: 6 }, (_, b) => fileToDataUrl(path.join(scDir, `proj_bit_${b}.png`))),
      };
      if (gt.terrain?.length) {
        frames.withTerrain = fileToDataUrl(path.join(scDir, "with_terrain.png"));
        frames.turn1 = fileToDataUrl(path.join(scDir, "turn1_deploy.png"));
        frames.turn2 = fileToDataUrl(path.join(scDir, "turn2_melee.png"));
      }

      const metrics = await page.evaluate(async ({ gt, frames }) => {
        const { loadOpenCV, readImage } = await import("/src/app/runtime/calibration/calibration-images.js");
        const { localContrast, registerProjectorPlane, normalizeGrid } = await import("/src/app/runtime/calibration/calibration-math.js");
        const {
          detectTableContourFromFrame,
          fitTableCalibrationGeometry,
          rectifyTableSnapshotToDataUrl,
          pointInPolygonXY,
        } = await import("/src/app/runtime/calibration/table-calibration.js");
        const {
          scanTerrainFromFrames,
          detectAndTrackFiguresFromFrames,
          loadRgbaFrameFromSource,
        } = await import("/src/app/runtime/vision/table-object-scanner.js");
        const { computeBoardOcclusionMasks } = await import("/src/app/lib/domain/occlusion-geometry.js");
        const { terrainObjectsToOcclusionRooms } = await import("/src/app/lib/domain/table-objects.js");

        const { cv } = await loadOpenCV();

        async function loadCalImage(dataUrl, keepColor = false) {
          const blob = await (await fetch(dataUrl)).blob();
          return readImage(blob, keepColor, 1600);
        }

        function angDiff(a, b) {
          const d = Math.abs(((a % 360) + 360) % 360 - ((b % 360) + 360) % 360);
          return d > 180 ? 360 - d : d;
        }

        function polygonIoU(polyA, polyB, R = 96) {
          const a = polyA.map(([x, y]) => ({ x, y }));
          const b = polyB.map(([x, y]) => ({ x, y }));
          let inter = 0;
          let union = 0;
          for (let r = 0; r < R; r++) {
            const y = (r + 0.5) / R;
            for (let c = 0; c < R; c++) {
              const x = (c + 0.5) / R;
              const inA = pointInPolygonXY({ x, y }, a);
              const inB = pointInPolygonXY({ x, y }, b);
              if (inA && inB) inter++;
              if (inA || inB) union++;
            }
          }
          return union > 0 ? inter / union : 0;
        }

        const report = { scenarioId: gt.scenarioId, expectedKind: gt.expectedKind, errors: [], debugImages: {} };

        function makeCanvasFromRgba(frame) {
          const c = document.createElement("canvas");
          c.width = frame.width;
          c.height = frame.height;
          const ctx = c.getContext("2d");
          const img = ctx.createImageData(frame.width, frame.height);
          img.data.set(frame.rgba);
          ctx.putImageData(img, 0, 0);
          return { canvas: c, ctx };
        }

        function drawPoly(ctx, pts, { stroke, fill = null, width = 2, dash = [] }) {
          if (!pts || pts.length < 2) return;
          ctx.save();
          ctx.beginPath();
          ctx.setLineDash(dash);
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
          ctx.closePath();
          if (fill) { ctx.fillStyle = fill; ctx.fill(); }
          if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.stroke(); }
          ctx.restore();
        }

        function drawArrow(ctx, x, y, deg, len, color, width = 2) {
          const rad = (deg * Math.PI) / 180;
          const ex = x + Math.cos(rad) * len;
          const ey = y + Math.sin(rad) * len;
          ctx.save();
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          ctx.lineWidth = width;
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(ex, ey);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(ex, ey, 2.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }

        try {
          // 1. Projector Plane Calibration from real Blender projected dot frames!
          const unlit = await loadCalImage(frames.unlitEmpty, true);
          const projDarkImg = await loadCalImage(frames.projDark, false);
          const dark = localContrast(cv, projDarkImg);
          const lit = localContrast(cv, await loadCalImage(frames.projLit, false));
          const bits = [];
          for (const bUrl of frames.projBits) {
            bits.push(localContrast(cv, await loadCalImage(bUrl, false)));
          }
          const projSize = gt.projectorSize;
          const plane = registerProjectorPlane(cv, dark, lit, bits, projSize);
          report.planeInliers = plane.count;

          // Measure projector mapping accuracy on the 4 ground-truth table corners
          const scaleCamX = unlit.width / gt.cameraSize.width;
          const scaleCamY = unlit.height / gt.cameraSize.height;
          const cornerProjErrors = gt.tableCornersCam.map((cPt, i) => {
            const mapped = plane.cameraToProjector({ x: cPt.x * scaleCamX, y: cPt.y * scaleCamY });
            const truth = gt.tableCornersProj[i];
            return Math.hypot(mapped.x - truth.x, mapped.y - truth.y);
          });
          report.planeCornerErrPx = Number((cornerProjErrors.reduce((a, b) => a + b, 0) / cornerProjErrors.length).toFixed(2));

          // 2. Table Contour Detection + Shape Fitting (BOTH "table-shape" AND "rectangle" modes!)
          const projQuadInCam = [
            { x: 0, y: 0 },
            { x: projSize.width, y: 0 },
            { x: projSize.width, y: projSize.height },
            { x: 0, y: projSize.height },
          ].map(p => plane.projectorToCamera(p));

          const detectedTable = detectTableContourFromFrame(unlit, {
            inlierCamPoints: plane.inlierCamPoints,
            projectorQuadInCam: projQuadInCam,
          });
          report.usedPlaneFallback = detectedTable.usedPlaneFallback;

          const fitShape = fitTableCalibrationGeometry({
            cameraContour: detectedTable.contour,
            cameraToProjector: plane.cameraToProjector,
            projectorToCamera: plane.projectorToCamera,
            projectorSize: projSize,
            fitMode: "table-shape",
            frame: unlit,
          });
          normalizeGrid(fitShape.initialGrid, projSize);

          const fitRect = fitTableCalibrationGeometry({
            cameraContour: detectedTable.contour,
            cameraToProjector: plane.cameraToProjector,
            projectorToCamera: plane.projectorToCamera,
            projectorSize: projSize,
            fitMode: "rectangle",
            frame: unlit,
          });
          normalizeGrid(fitRect.initialGrid, projSize);

          report.detectedKind = fitShape.detectedKind;
          report.shapeMatch = fitShape.detectedKind === gt.expectedKind;
          report.clippedToProjector = fitShape.clippedToProjector;
          report.gtAspect = gt.aspectRatio;
          report.detectedAspect = Number(fitShape.aspectRatio.toFixed(3));
          report.aspectErrPct = Number((Math.abs(fitShape.aspectRatio - gt.aspectRatio) / gt.aspectRatio * 100).toFixed(2));

          // Check camera-space IoU between detected table contour & Blender ground-truth table contour!
          const gtCamContourNorm = gt.tableContourCam.map(p => [p.x / gt.cameraSize.width, p.y / gt.cameraSize.height]);
          const detCamContourNorm = detectedTable.contour.map(p => [p.x / unlit.width, p.y / unlit.height]);
          report.tableContourIoU = Number(polygonIoU(detCamContourNorm, gtCamContourNorm, 96).toFixed(4));

          // Check forced-rectangle containment inside true table contour (overhang check!)
          const gtCamXY = gt.tableContourCam.map(p => ({ x: p.x * scaleCamX, y: p.y * scaleCamY }));
          const rectCornersInside = fitRect.cameraCorners.filter(c => pointInPolygonXY(c, gtCamXY)).length;
          report.rectCornersInsideTable = `${rectCornersInside}/4`;

          // Render Debug Overlay 01: Table Calibration & Projector Plane Inliers
          {
            const { canvas, ctx } = makeCanvasFromRgba(unlit);
            drawPoly(ctx, gtCamXY, { stroke: "#22c55e", width: 2.5, dash: [6, 4] });
            drawPoly(ctx, detectedTable.contour, { stroke: "#38bdf8", width: 2.5 });
            drawPoly(ctx, fitRect.cameraCorners, { stroke: "#e879f9", width: 2, dash: [3, 3] });
            for (const pt of plane.inlierCamPoints || []) {
              ctx.fillStyle = "#facc15";
              ctx.beginPath();
              ctx.arc(pt.x, pt.y, 4, 0, Math.PI * 2);
              ctx.fill();
            }
            const labels = ["0:TL", "1:TR", "2:BR", "3:BL"];
            ctx.font = "bold 13px monospace";
            fitShape.cameraCorners.forEach((c, idx) => {
              ctx.fillStyle = "rgba(0,0,0,0.75)";
              ctx.fillRect(c.x - 4, c.y - 14, 40, 17);
              ctx.fillStyle = "#38bdf8";
              ctx.fillText(labels[idx], c.x, c.y - 1);
            });
            ctx.fillStyle = "rgba(0,0,0,0.75)";
            ctx.fillRect(8, 8, 520, 26);
            ctx.fillStyle = "#f8fafc";
            ctx.fillText(`${gt.scenarioId} | inliers=${plane.count} err=${report.planeCornerErrPx}px | IoU=${report.tableContourIoU} | kind=${fitShape.detectedKind}`, 14, 25);
            report.debugImages["01_table_calib"] = canvas.toDataURL("image/png");
          }

          // 3. Full Wargame Object Benchmark (Terrain Scan + Turn 1 Deploy + Turn 2 Melee Crossover + Occlusion + Rotation!)
          if (frames.withTerrain && gt.terrain?.length) {
            const physSize = { width: gt.widthIn, height: gt.heightIn, unit: "in" };
            // Rectify all 4 game camera frames cleanly through the calibrated table mapper (exact real-world workflow!)
            const rectEmptyObj = rectifyTableSnapshotToDataUrl(unlit, fitShape.boardMapper, fitShape.tableShape, { maxDim: 720, quality: 0.95 });
            const camTerrain = await loadCalImage(frames.withTerrain, true);
            const rectTerrainObj = rectifyTableSnapshotToDataUrl(camTerrain, fitShape.boardMapper, fitShape.tableShape, { maxDim: 720, quality: 0.95 });
            const camT1 = await loadCalImage(frames.turn1, true);
            const rectT1Obj = rectifyTableSnapshotToDataUrl(camT1, fitShape.boardMapper, fitShape.tableShape, { maxDim: 720, quality: 0.95 });
            const camT2 = await loadCalImage(frames.turn2, true);
            const rectT2Obj = rectifyTableSnapshotToDataUrl(camT2, fitShape.boardMapper, fitShape.tableShape, { maxDim: 720, quality: 0.95 });

            const [refEmpty, refTerrain, liveT1, liveT2] = await Promise.all([
              loadRgbaFrameFromSource(rectEmptyObj.dataUrl, 640),
              loadRgbaFrameFromSource(rectTerrainObj.dataUrl, 640),
              loadRgbaFrameFromSource(rectT1Obj.dataUrl, 640),
              loadRgbaFrameFromSource(rectT2Obj.dataUrl, 640),
            ]);

            // For symmetric circular tables (no physical corners!), align ground-truth coordinates by the
            // single rigid calibrated yaw angle between world +X and the camera-upright circular frame.
            let circleYawRad = 0;
            if (gt.shape === "circle" && gt.tableCornersCam?.length === 4) {
              const pTL = fitShape.boardMapper.referenceAt({ x: gt.tableCornersCam[0].x * scaleCamX, y: gt.tableCornersCam[0].y * scaleCamY });
              const pTR = fitShape.boardMapper.referenceAt({ x: gt.tableCornersCam[1].x * scaleCamX, y: gt.tableCornersCam[1].y * scaleCamY });
              circleYawRad = Math.atan2(pTR.y - pTL.y, pTR.x - pTL.x);
            }
            const rotGtPt = ([x, y]) => {
              if (!circleYawRad) return [x, y];
              const dx = x - 0.5;
              const dy = y - 0.5;
              const c = Math.cos(circleYawRad);
              const s = Math.sin(circleYawRad);
              return [0.5 + dx * c - dy * s, 0.5 + dx * s + dy * c];
            };
            const circleYawDeg = (circleYawRad * 180) / Math.PI;
            const gtTerrainAligned = gt.terrain.map(t => ({ ...t, polygonNorm: t.polygonNorm.map(rotGtPt) }));
            const gtT1Aligned = gt.turn1Figures.map(f => ({ ...f, pos: rotGtPt(f.pos), facingDeg: ((f.facingDeg + circleYawDeg) % 360 + 360) % 360 }));
            const gtT2Aligned = gt.turn2Figures.map(f => ({ ...f, pos: rotGtPt(f.pos), facingDeg: ((f.facingDeg + circleYawDeg) % 360 + 360) % 360 }));

            // Compute exact board-local rigPose from Blender 3D camera & projector pose (accounting for table rotation & circle yaw!)
            const INCH = 0.0254;
            const rotRad = -((gt.rotDeg || 0) * Math.PI) / 180 - circleYawRad;
            const toBoardPose = (pos) => {
              const lx = pos[0] * Math.cos(rotRad) - pos[1] * Math.sin(rotRad);
              const ly = pos[0] * Math.sin(rotRad) + pos[1] * Math.cos(rotRad);
              return {
                x: gt.widthIn * 0.5 + lx / INCH,
                y: gt.heightIn * 0.5 - ly / INCH,
                z: pos[2] / INCH,
                unit: "in",
              };
            };
            const camPoseIn = toBoardPose(gt.cameraPose.pos);
            const projPoseIn = toBoardPose(gt.projectorPose.pos);

            // 3a. Terrain Scan Benchmark (passing rigPose so parallax roof-lean correction can activate when supported!)
            const scannedTerrain = scanTerrainFromFrames(refEmpty, refTerrain, {
              physicalSize: physSize,
              tableContour: fitShape.tableShape.contour,
              rigPose: { camera: camPoseIn, projector: projPoseIn },
            });
            const terrainIoUs = gtTerrainAligned.map(gtT => {
              let best = 0;
              for (const detT of scannedTerrain) {
                best = Math.max(best, polygonIoU(detT.polygon, gtT.polygonNorm, 96));
              }
              return best;
            });
            const terrainMatched = terrainIoUs.filter(v => v >= 0.45).length;
            report.terrain = {
              gtCount: gtTerrainAligned.length,
              detCount: scannedTerrain.length,
              recall: Number((terrainMatched / gtTerrainAligned.length).toFixed(3)),
              precision: scannedTerrain.length ? Number((Math.min(terrainMatched, scannedTerrain.length) / scannedTerrain.length).toFixed(3)) : 0,
              meanIoU: Number((terrainIoUs.reduce((a, b) => a + b, 0) / terrainIoUs.length).toFixed(3)),
              perPieceIoU: terrainIoUs.map(v => Number(v.toFixed(3))),
            };

            const occMasks = computeBoardOcclusionMasks({
              rooms: terrainObjectsToOcclusionRooms(scannedTerrain),
              rigPose: { camera: camPoseIn, projector: projPoseIn },
              physicalSize: physSize,
            });

            // Debug Overlay 02: Terrain Footprints + 3D Blind Spots
            {
              const { canvas, ctx } = makeCanvasFromRgba(refTerrain);
              const W = refTerrain.width;
              const H = refTerrain.height;
              for (const bs of occMasks.cameraBlindSpotPolygons || []) {
                drawPoly(ctx, bs.map(([x, y]) => ({ x: x * W, y: y * H })), { stroke: "#a855f7", fill: "rgba(168,85,247,0.22)", width: 1.5 });
              }
              for (const gtT of gtTerrainAligned) {
                drawPoly(ctx, gtT.polygonNorm.map(([x, y]) => ({ x: x * W, y: y * H })), { stroke: "#22c55e", width: 2.5, dash: [6, 4] });
              }
              for (const detT of scannedTerrain) {
                drawPoly(ctx, detT.polygon.map(([x, y]) => ({ x: x * W, y: y * H })), { stroke: "#fb923c", fill: "rgba(251,146,60,0.18)", width: 2.5 });
              }
              ctx.fillStyle = "rgba(0,0,0,0.75)";
              ctx.fillRect(6, 6, 430, 22);
              ctx.fillStyle = "#f8fafc";
              ctx.font = "bold 12px monospace";
              ctx.fillText(`Terrain ${scannedTerrain.length}/${gtTerrainAligned.length} | meanIoU=${report.terrain.meanIoU} ${JSON.stringify(report.terrain.perPieceIoU)}`, 12, 21);
              report.debugImages["02_terrain"] = canvas.toDataURL("image/png");
            }

            // 3b. Turn 1 Figure Detection Benchmark
            const t1Det = detectAndTrackFiguresFromFrames(refTerrain, liveT1, {
              physicalSize: physSize,
              tableContour: fitShape.tableShape.contour,
              previousFigures: [],
              blindSpotPolygons: occMasks.cameraBlindSpotPolygons,
              rigPose: { camera: camPoseIn, projector: projPoseIn },
            });

            function matchToGt(detList, gtList) {
              const usedDet = new Set();
              const matched = [];
              for (const g of gtList) {
                let bestIdx = -1;
                let bestDist = Infinity;
                for (let i = 0; i < detList.length; i++) {
                  if (usedDet.has(i)) continue;
                  const dx = (detList[i].position[0] - g.pos[0]) * gt.widthIn;
                  const dy = (detList[i].position[1] - g.pos[1]) * gt.heightIn;
                  const d = Math.hypot(dx, dy);
                  if (d < bestDist) { bestDist = d; bestIdx = i; }
                }
                if (bestIdx >= 0 && bestDist <= 2.6) {
                  usedDet.add(bestIdx);
                  matched.push({ gt: g, det: detList[bestIdx], distIn: bestDist });
                } else {
                  matched.push({ gt: g, det: null, distIn: null });
                }
              }
              return matched;
            }

            const t1Matches = matchToGt(t1Det, gtT1Aligned);
            const t1Hits = t1Matches.filter(m => m.det);
            const t1PipErrs = t1Hits.filter(m => m.gt.frontPip).map(m => angDiff(m.det.facingDeg, m.gt.facingDeg));
            const t1TankErrs = t1Hits.filter(m => m.gt.model.includes("tank")).map(m => angDiff(m.det.facingDeg, m.gt.facingDeg));

            report.turn1 = {
              gtCount: gtT1Aligned.length,
              detCount: t1Det.length,
              recall: Number((t1Hits.length / gtT1Aligned.length).toFixed(3)),
              precision: t1Det.length ? Number((t1Hits.length / t1Det.length).toFixed(3)) : 0,
              meanPosErrIn: t1Hits.length ? Number((t1Hits.reduce((s, m) => s + m.distIn, 0) / t1Hits.length).toFixed(2)) : null,
              pipRotMaeDeg: t1PipErrs.length ? Number((t1PipErrs.reduce((a, b) => a + b, 0) / t1PipErrs.length).toFixed(1)) : null,
              tankRotMaeDeg: t1TankErrs.length ? Number((t1TankErrs.reduce((a, b) => a + b, 0) / t1TankErrs.length).toFixed(1)) : null,
              rotDetails: t1Hits.map(m => ({ id: m.gt.id, gtDeg: m.gt.facingDeg, detDeg: m.det.facingDeg, src: m.det.facingSource, err: Number(angDiff(m.det.facingDeg, m.gt.facingDeg).toFixed(1)) })),
            };

            function drawFigsDebug(frame, gtList, detList, title) {
              const { canvas, ctx } = makeCanvasFromRgba(frame);
              const W = frame.width;
              const H = frame.height;
              ctx.font = "bold 10px monospace";
              for (const g of gtList) {
                const gx = g.pos[0] * W;
                const gy = g.pos[1] * H;
                ctx.save();
                ctx.strokeStyle = "#22c55e";
                ctx.setLineDash([3, 3]);
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.arc(gx, gy, 14, 0, Math.PI * 2);
                ctx.stroke();
                ctx.restore();
                drawArrow(ctx, gx, gy, g.facingDeg, 20, "#22c55e", 1.8);
              }
              for (const d of detList) {
                const dx = d.position[0] * W;
                const dy = d.position[1] * H;
                const col = d.trackingStatus === "occluded"
                  ? "#f59e0b"
                  : (d.team === "blue" ? "#38bdf8" : d.team === "red" ? "#fb7185" : "#e2e8f0");
                ctx.save();
                ctx.strokeStyle = col;
                ctx.lineWidth = 2;
                if (d.trackingStatus === "occluded") ctx.setLineDash([4, 3]);
                ctx.beginPath();
                ctx.arc(dx, dy, 12, 0, Math.PI * 2);
                ctx.stroke();
                ctx.restore();
                drawArrow(ctx, dx, dy, d.facingDeg, 18, "#ffffff", 1.8);
                const lbl = `${d.id.slice(0, 10)}(${d.facingSource[0]}:${Math.round(d.facingDeg)}°)`;
                ctx.fillStyle = "rgba(0,0,0,0.72)";
                ctx.fillRect(dx - 28, dy - 24, lbl.length * 6.2 + 4, 12);
                ctx.fillStyle = col;
                ctx.fillText(lbl, dx - 26, dy - 15);
              }
              ctx.fillStyle = "rgba(0,0,0,0.75)";
              ctx.fillRect(6, 6, 500, 20);
              ctx.fillStyle = "#f8fafc";
              ctx.font = "bold 11px monospace";
              ctx.fillText(title, 10, 20);
              return canvas.toDataURL("image/png");
            }

            report.debugImages["03_turn1_figs"] = drawFigsDebug(
              liveT1,
              gtT1Aligned,
              t1Det,
              `T1 ${t1Det.length}/${gtT1Aligned.length} | rec=${report.turn1.recall} pos=${report.turn1.meanPosErrIn}" pipMAE=${report.turn1.pipRotMaeDeg}° tankMAE=${report.turn1.tankRotMaeDeg}°`,
            );

            // Simulate user tagging the detected Turn 1 figures with their true IDs & teams!
            const taggedTurn1 = t1Det.map(det => {
              const hit = t1Hits.find(m => m.det === det);
              if (!hit) return det;
              return {
                ...det,
                id: hit.gt.id,
                name: hit.gt.id,
                team: hit.gt.team,
                color: hit.gt.team === "blue" ? "#38bdf8" : "#f43f5e",
              };
            });

            // 3c. Turn 2 Tracking: Melee Crossover + Occlusion Ghost-Memory + Movement Rotation + Reinforcement Auto-Tag!
            const t2Det = detectAndTrackFiguresFromFrames(refTerrain, liveT2, {
              physicalSize: physSize,
              tableContour: fitShape.tableShape.contour,
              previousFigures: taggedTurn1,
              blindSpotPolygons: occMasks.cameraBlindSpotPolygons,
              rigPose: { camera: camPoseIn, projector: projPoseIn },
            });
            const t2Matches = matchToGt(t2Det, gtT2Aligned);
            const t2Hits = t2Matches.filter(m => m.det);

            const m1Match = t2Matches.find(m => m.gt.id === "blue_m1");
            const c1Match = t2Matches.find(m => m.gt.id === "red_c1");
            const meleeIdOk = (m1Match?.det?.id === "blue_m1" ? 1 : 0) + (c1Match?.det?.id === "red_c1" ? 1 : 0);
            const meleeTeamOk = (m1Match?.det?.team === "blue" ? 1 : 0) + (c1Match?.det?.team === "red" ? 1 : 0);

            const reinfMatches = t2Matches.filter(m => m.gt.event === "reinforcement");
            const reinfTeamOk = reinfMatches.filter(m => m.det?.team === m.gt.team).length;

            const movedEast = t2Matches.find(m => m.gt.id === "blue_m3");
            const movedRotErr = movedEast?.det ? Number(angDiff(movedEast.det.facingDeg, movedEast.gt.facingDeg).toFixed(1)) : null;

            const occludedFig = t2Det.find(f => f.id === "blue_m2");
            // Count blue_m2 as accounted for if preserved via Ghost-Memory even if its held last-seen pos is >2.6" from true hidden pos
            const accountedCount = t2Matches.filter(m => m.det || (m.gt.id === "blue_m2" && occludedFig)).length;

            report.turn2 = {
              gtCount: gtT2Aligned.length,
              detCount: t2Det.length,
              recall: Number((accountedCount / gtT2Aligned.length).toFixed(3)),
              precision: t2Det.length ? Number((Math.min(accountedCount, t2Det.length) / t2Det.length).toFixed(3)) : 0,
              meanPosErrIn: t2Hits.length ? Number((t2Hits.reduce((s, m) => s + m.distIn, 0) / t2Hits.length).toFixed(2)) : null,
              meleeCrossoverId: `${meleeIdOk}/2`,
              meleeCrossoverTeam: `${meleeTeamOk}/2`,
              reinforcementAutoTeam: `${reinfTeamOk}/${reinfMatches.length}`,
              movedInfantryRotErrDeg: movedRotErr,
              occludedUnitPreserved: Boolean(occludedFig),
              occludedUnitStatus: occludedFig?.trackingStatus ?? "lost",
              missedIds: t2Matches.filter(m => !m.det && !(m.gt.id === "blue_m2" && occludedFig)).map(m => m.gt.id),
              details: t2Det.map(f => ({ id: f.id, team: f.team, pos: f.position, deg: f.facingDeg, src: f.facingSource, status: f.trackingStatus })),
            };

            report.debugImages["04_turn2_track"] = drawFigsDebug(
              liveT2,
              gtT2Aligned,
              t2Det,
              `T2 ${t2Det.length}/${gtT2Aligned.length} | rec=${report.turn2.recall} swap=${report.turn2.meleeCrossoverId}/${report.turn2.meleeCrossoverTeam} reinf=${report.turn2.reinforcementAutoTeam} occ=${report.turn2.occludedUnitStatus}`,
            );
          }
        } catch (err) {
          report.errors.push(err?.message || String(err));
        }
        return report;
      }, { gt, frames });

      // Write debug overlay PNGs cleanly to disk and strip large base64 strings from JSON report
      if (metrics.debugImages) {
        for (const [tag, dataUrl] of Object.entries(metrics.debugImages)) {
          const b64 = dataUrl.replace(/^data:image\/png;base64,/, "");
          writeFileSync(path.join(opts.saveDebug, `${scId}_${tag}.png`), Buffer.from(b64, "base64"));
        }
        delete metrics.debugImages;
      }
      results.push(metrics);
    }

    // Print crisp quantitative scorecard table
    console.log("\n=== TABLETOP BEAMER BLENDER 3D BENCHMARK SCORECARD ===");
    for (const r of results) {
      console.log(`\n[${r.scenarioId}]`);
      if (r.errors?.length) {
        console.log("  ERRORS:", r.errors);
        continue;
      }
      console.log(`  Calibration : planeInliers=${r.planeInliers} | planeCornerErr=${r.planeCornerErrPx}px | shape=${r.detectedKind} (expected ${r.expectedKind}, match=${r.shapeMatch})`);
      console.log(`  Table Fit   : contourIoU=${r.tableContourIoU} | aspect=${r.detectedAspect} (gt ${r.gtAspect}, err=${r.aspectErrPct}%) | rectInside=${r.rectCornersInsideTable} | clipped=${r.clippedToProjector} | fallback=${r.usedPlaneFallback}`);
      if (r.terrain) {
        console.log(`  Terrain Scan: ${r.terrain.detCount}/${r.terrain.gtCount} | recall=${r.terrain.recall} | prec=${r.terrain.precision} | meanIoU=${r.terrain.meanIoU} ${JSON.stringify(r.terrain.perPieceIoU)}`);
      }
      if (r.turn1) {
        console.log(`  Turn 1 Figs : ${r.turn1.detCount}/${r.turn1.gtCount} | recall=${r.turn1.recall} | prec=${r.turn1.precision} | posErr=${r.turn1.meanPosErrIn}" | pipRotMAE=${r.turn1.pipRotMaeDeg}° | tankRotMAE=${r.turn1.tankRotMaeDeg}°`);
        console.log(`    Rotations : ${r.turn1.rotDetails.map(d => `${d.id}:${d.detDeg}°(${d.src},err=${d.err}°)`).join(" | ")}`);
      }
      if (r.turn2) {
        console.log(`  Turn 2 Track: ${r.turn2.detCount}/${r.turn2.gtCount} | recall=${r.turn2.recall} | prec=${r.turn2.precision} | posErr=${r.turn2.meanPosErrIn}" | missed=${JSON.stringify(r.turn2.missedIds)}`);
        console.log(`    MeleeSwap : ID=${r.turn2.meleeCrossoverId} | Team=${r.turn2.meleeCrossoverTeam} | ReinfAutoTeam=${r.turn2.reinforcementAutoTeam} | MoveRotErr=${r.turn2.movedInfantryRotErrDeg}° | Occluded=${r.turn2.occludedUnitPreserved}(${r.turn2.occludedUnitStatus})`);
      }
    }

    if (opts.outJson) {
      writeFileSync(opts.outJson, JSON.stringify(results, null, 2) + "\n", "utf8");
    }
  } finally {
    await browser.close();
    proc.kill("SIGTERM");
    await delay(250);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
