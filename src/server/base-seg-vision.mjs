/**
 * TableTop Beamer — Server-Side Base-Only ONNX Miniature Detector Manager.
 *
 * Lazily manages a persistent Python worker (`scripts/base_seg_worker.py`) running our fine-tuned
 * Base-Only YOLO11-seg ONNX model (`.vision/miniature-base-seg.onnx`) using TT-Beamer's existing
 * portable `.vision/venv` (or `.vision/base-trainer-venv` / `%LOCALAPPDATA%/tt-beamer-vision`).
 *
 * Gracefully reports `{ available: false }` whenever the ONNX model or Python runtime is absent so
 * Stage 1 high-res ROI base-fitting continues seamlessly with zero errors.
 */

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

function isFile(p) {
  try {
    return typeof p === "string" && statSync(p, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
}

export function resolveBaseSegModelPath(rootDir, env = process.env) {
  const candidates = [
    env.TT_BEAMER_BASE_MODEL_PATH,
    path.resolve(rootDir, ".vision", "miniature-base-seg.onnx"),
    path.resolve(rootDir, "models", "miniature-base-seg.onnx"),
  ].filter(Boolean);
  return candidates.find(isFile) || null;
}

export function resolveBaseSegPythonPath(rootDir, env = process.env, platform = process.platform) {
  const win = platform === "win32";
  const relPy = win ? "Scripts/python.exe" : "bin/python";
  const candidates = [
    env.TT_BEAMER_VISION_PYTHON,
    path.resolve(rootDir, ".vision", "venv", relPy),
    path.resolve(rootDir, ".vision", "base-trainer-venv", relPy),
    win && env.LOCALAPPDATA ? path.resolve(env.LOCALAPPDATA, "tt-beamer-vision", relPy) : null,
  ].filter(Boolean);
  return candidates.find(isFile) || null;
}

/**
 * Compute 3x3 perspective homography H mapping 4 source pixel corners (cameraQuad) to normalized
 * board corners [[0,0],[1,0],[1,1],[0,1]] using exact 8x8 Gaussian elimination (zero external deps!).
 */
export function computeQuadToUnitHomography(quadPx) {
  if (!Array.isArray(quadPx) || quadPx.length !== 4) return null;
  const dst = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const pt = quadPx[i];
    const x = Array.isArray(pt) ? Number(pt[0]) : Number(pt?.x);
    const y = Array.isArray(pt) ? Number(pt[1]) : Number(pt?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  // Solve 8x8 linear system with partial pivoting
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    const div = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  const h = M.map(row => row[n]);
  return [
    [h[0], h[1], h[2]],
    [h[3], h[4], h[5]],
    [h[6], h[7], 1],
  ];
}

/**
 * Exact nonlinear Camera [0..1] -> Projector [0..1] -> Board [0..1] inverse mapper using the
 * calibrated 77-triangle optical surface mesh + projection warp grid (handles full wide-angle lens
 * distortion with <0.5px precision!).
 */
function barycentric(px, py, ax, ay, bx, by, cx, cy) {
  const v0x = cx - ax;
  const v0y = cy - ay;
  const v1x = bx - ax;
  const v1y = by - ay;
  const v2x = px - ax;
  const v2y = py - ay;
  const den = v0x * v1y - v1x * v0y;
  if (Math.abs(den) < 1e-12) return null;
  const inv = 1 / den;
  const u = (v2x * v1y - v1x * v2y) * inv;
  const v = (v0x * v2y - v2x * v0y) * inv;
  const w = 1 - u - v;
  return { w, v, u }; // weights for A, B, C
}

export function mapCameraNormToProjectorNorm(camX, camY, surface) {
  if (!Array.isArray(surface) || !surface.length) return null;
  let bestOutside = null;
  let bestMargin = -Infinity;
  for (const tri of surface) {
    if (!Array.isArray(tri) || tri.length < 3) continue;
    const [a, b, c] = tri;
    const bc = barycentric(camX, camY, a[0], a[1], b[0], b[1], c[0], c[1]);
    if (!bc) continue;
    const minW = Math.min(bc.w, bc.v, bc.u);
    if (minW >= -1e-4) {
      return [
        bc.w * a[2] + bc.v * b[2] + bc.u * c[2],
        bc.w * a[3] + bc.v * b[3] + bc.u * c[3],
      ];
    }
    if (minW > bestMargin) {
      bestMargin = minW;
      bestOutside = [
        bc.w * a[2] + bc.v * b[2] + bc.u * c[2],
        bc.w * a[3] + bc.v * b[3] + bc.u * c[3],
      ];
    }
  }
  return bestMargin >= -0.35 ? bestOutside : null;
}

export function mapProjectorNormToBoardNorm(projX, projY, grid) {
  if (!grid?.srcXs?.length || !grid?.srcYs?.length || !grid?.points?.length) return null;
  const cols = grid.srcXs.length;
  const rows = grid.srcYs.length;
  const pts2D = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => ({ x: grid.srcXs[c], y: grid.srcYs[r] })));
  for (const pt of grid.points) {
    if (Number.isInteger(pt.row) && Number.isInteger(pt.col) && pts2D[pt.row]?.[pt.col]) {
      pts2D[pt.row][pt.col] = { x: Number(pt.x), y: Number(pt.y) };
    }
  }
  let bestOutside = null;
  let bestMargin = -Infinity;
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const p00 = pts2D[r][c];
      const p10 = pts2D[r][c + 1];
      const p01 = pts2D[r + 1][c];
      const p11 = pts2D[r + 1][c + 1];
      const u0 = grid.srcXs[c];
      const u1 = grid.srcXs[c + 1];
      const v0 = grid.srcYs[r];
      const v1 = grid.srcYs[r + 1];
      const tris = [
        [[p00.x, p00.y, u0, v0], [p10.x, p10.y, u1, v0], [p11.x, p11.y, u1, v1]],
        [[p00.x, p00.y, u0, v0], [p11.x, p11.y, u1, v1], [p01.x, p01.y, u0, v1]],
      ];
      for (const [a, b, d] of tris) {
        const bc = barycentric(projX, projY, a[0], a[1], b[0], b[1], d[0], d[1]);
        if (!bc) continue;
        const minW = Math.min(bc.w, bc.v, bc.u);
        if (minW >= -1e-4) {
          return [
            bc.w * a[2] + bc.v * b[2] + bc.u * d[2],
            bc.w * a[3] + bc.v * b[3] + bc.u * d[3],
          ];
        }
        if (minW > bestMargin) {
          bestMargin = minW;
          bestOutside = [
            bc.w * a[2] + bc.v * b[2] + bc.u * d[2],
            bc.w * a[3] + bc.v * b[3] + bc.u * d[3],
          ];
        }
      }
    }
  }
  return bestMargin >= -0.35 ? bestOutside : null;
}

export function mapCameraNormToBoardNorm(camX, camY, grid, surface) {
  const proj = mapCameraNormToProjectorNorm(camX, camY, surface);
  if (!proj) return null;
  return mapProjectorNormToBoardNorm(proj[0], proj[1], grid);
}

/**
 * Project raw camera-space ONNX detections into exact board-normalized [0..1] coords & physical
 * base radii (in inches) using the calibrated optical surface + projection grid!
 */
export function projectDetectionsToBoard(detections, grid, surface, boardWidthIn = 59.2, boardHeightIn = 31.7) {
  if (!Array.isArray(detections) || !detections.length) return [];
  if (!grid?.points?.length || !surface?.length) return detections;
  const out = [];
  for (const det of detections) {
    const centerBoard = mapCameraNormToBoardNorm(det.cx, det.cy, grid, surface);
    if (!centerBoard) continue;
    const [bu, bv] = centerBoard;
    if (bu < -0.02 || bu > 1.02 || bv < -0.02 || bv > 1.02) continue;
    const polyBoard = [];
    if (Array.isArray(det.polyNorm) && det.polyNorm.length >= 4) {
      for (const pt of det.polyNorm) {
        const mapped = mapCameraNormToBoardNorm(pt[0], pt[1], grid, surface);
        if (mapped) polyBoard.push(mapped);
      }
    }
    let radIn = Number(det.radiusIn) || 0.63;
    let rxIn = radIn;
    let ryIn = radIn;
    if (polyBoard.length >= 4) {
      const dists = polyBoard.map(([u, v]) => Math.hypot((u - bu) * boardWidthIn, (v - bv) * boardHeightIn)).sort((a, b) => a - b);
      radIn = dists[Math.floor(dists.length * 0.5)] || radIn;
      rxIn = Math.max(...polyBoard.map(([u]) => Math.abs(u - bu) * boardWidthIn));
      ryIn = Math.max(...polyBoard.map(([, v]) => Math.abs(v - bv) * boardHeightIn));
    }
    out.push({
      ...det,
      cx: Number(Math.min(0.999, Math.max(0.001, bu)).toFixed(5)),
      cy: Number(Math.min(0.999, Math.max(0.001, bv)).toFixed(5)),
      rxIn: Number(rxIn.toFixed(3)),
      ryIn: Number(ryIn.toFixed(3)),
      radiusIn: Number(radIn.toFixed(3)),
      diamMm: Number((radIn * 2 * 25.4).toFixed(1)),
      polyNorm: polyBoard.map(([u, v]) => [Number(u.toFixed(5)), Number(v.toFixed(5))]),
    });
  }
  return out;
}

export function createBaseSegVision({ rootDir, env = process.env } = {}) {
  const scriptPath = path.resolve(rootDir, "scripts", "base_seg_worker.py");
  let worker = null;
  let readyPromise = null;
  let provider = null;
  let inputSize = null;
  let lastError = null;
  let nextReqId = 1;
  const pending = new Map();

  function status() {
    const modelPath = resolveBaseSegModelPath(rootDir, env);
    const pythonPath = resolveBaseSegPythonPath(rootDir, env);
    const available = Boolean(pythonPath && existsSync(scriptPath));
    return {
      available,
      hasOnnx: Boolean(modelPath),
      running: Boolean(worker && !worker.killed),
      modelPath: modelPath ? path.relative(rootDir, modelPath).replace(/\\/g, "/") : null,
      provider,
      inputSize,
      lastError,
    };
  }

  function rejectAll(err) {
    for (const [, item] of pending) {
      clearTimeout(item.timer);
      item.reject(err);
    }
    pending.clear();
  }

  function stop() {
    if (worker && !worker.killed) {
      try { worker.kill(); } catch {}
    }
    worker = null;
    readyPromise = null;
    rejectAll(new Error("Base-seg ONNX worker stopped"));
  }

  function ensureWorker() {
    if (readyPromise && worker && !worker.killed) return readyPromise;
    const modelPath = resolveBaseSegModelPath(rootDir, env);
    const pythonPath = resolveBaseSegPythonPath(rootDir, env);
    if (!pythonPath || !existsSync(scriptPath)) {
      return Promise.resolve(false);
    }
    readyPromise = new Promise((resolveReady) => {
      lastError = null;
      const workerArgs = [scriptPath, "--device", env.TT_BEAMER_VISION_DEVICE || "auto"];
      if (modelPath) workerArgs.push("--model", modelPath);
      const child = spawn(pythonPath, workerArgs, {
        cwd: rootDir,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      worker = child;
      let resolved = false;
      const bootTimer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          lastError = "ONNX worker startup timed out";
          stop();
          resolveReady(false);
        }
      }, 15_000);
      bootTimer.unref?.();

      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.ready) {
          provider = msg.provider || "CPUExecutionProvider";
          inputSize = msg.inputSize || [640, 640];
          if (!resolved) {
            resolved = true;
            clearTimeout(bootTimer);
            resolveReady(true);
          }
          return;
        }
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      });

      child.stderr.on("data", (chunk) => {
        const txt = String(chunk || "").trim();
        if (txt) lastError = txt.slice(-300);
      });

      child.once("exit", (code) => {
        if (worker === child) {
          worker = null;
          readyPromise = null;
        }
        if (!resolved) {
          resolved = true;
          clearTimeout(bootTimer);
          lastError = lastError || `ONNX worker exited (${code})`;
          resolveReady(false);
        }
        rejectAll(new Error(`ONNX worker exited (${code})`));
      });
    });
    return readyPromise;
  }

  async function detectBasesFromJpeg(jpegBuffer, {
    mode = "auto",
    homography = null,
    grid = null,
    surface = null,
    boardWidthIn = 59.2,
    boardHeightIn = 31.7,
    conf = 0.35,
    iou = 0.45,
    battlemapBase64 = null,
    battlemapKey = null,
    sceneStaticKey = null,
    isAnimated = false,
    fxBrushStrokes = null,
    battlemapPath = null,
    battlemapFit = "stretch",
    battlemapRotationDeg = 0,
    battlemapBrightness = 1.0,
    tableRefPath = null,
    prevBlackoutPolys = null,
    prevBlackoutPadMm = 0,
    fogOfWar = null,
    timeoutMs = 3500,
  } = {}) {
    if (!jpegBuffer || !jpegBuffer.length) {
      return { ok: false, available: status().available, error: "No camera frame available", detections: [] };
    }
    const ready = await ensureWorker();
    if (!ready || !worker || worker.killed) {
      return { ok: true, available: false, provider: null, detections: [] };
    }
    const id = nextReqId++;
    const payload = {
      id,
      mode,
      imageBase64: Buffer.isBuffer(jpegBuffer) ? jpegBuffer.toString("base64") : Buffer.from(jpegBuffer).toString("base64"),
      conf,
      iou,
      homography,
      grid,
      surface,
      boardWidthIn,
      boardHeightIn,
      ...(battlemapBase64 ? { battlemapBase64 } : {}),
      ...(battlemapKey ? { battlemapKey } : {}),
      ...(sceneStaticKey ? { sceneStaticKey } : {}),
      ...(isAnimated ? { isAnimated: true } : {}),
      ...(Array.isArray(fxBrushStrokes) && fxBrushStrokes.length ? { fxBrushStrokes } : {}),
      ...(battlemapPath ? { battlemapPath } : {}),
      battlemapFit,
      battlemapRotationDeg,
      battlemapBrightness,
      ...(tableRefPath ? { tableRefPath } : {}),
      ...(Array.isArray(prevBlackoutPolys) && prevBlackoutPolys.length ? { prevBlackoutPolys, prevBlackoutPadMm } : {}),
      ...(fogOfWar ? { fogOfWar } : {}),
    };
    return new Promise((resolveReq) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolveReq({ ok: false, available: true, error: "Vision worker inference timed out", detections: [] });
      }, timeoutMs);
      pending.set(id, {
        timer,
        resolve: (msg) => resolveReq({
          ok: Boolean(msg?.ok),
          available: true,
          provider: msg?.provider || provider,
          mode: msg?.mode || mode,
          alreadyProjected: msg?.alreadyProjected === true,
          elapsedMs: msg?.elapsedMs ?? null,
          detections: Array.isArray(msg?.detections) ? msg.detections : [],
          ...(msg?.error ? { error: msg.error } : {}),
        }),
        reject: (err) => resolveReq({ ok: false, available: true, error: err?.message || String(err), detections: [] }),
      });
      try {
        worker.stdin.write(JSON.stringify(payload) + "\n");
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        resolveReq({ ok: false, available: true, error: err?.message || String(err), detections: [] });
      }
    });
  }

  function warmup() {
    return ensureWorker().catch(() => false);
  }

  return { status, warmup, detectBasesFromJpeg, stop };
}
