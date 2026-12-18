// ARCHIVED SNAPSHOT (v2.3.0) — Server detectBaseObjects wiring for RPG / Wargame Figure Detection
// Extracted from server.mjs prior to v2.3.0 shelving.

  detectBaseObjects: async (targetBoardId, { conf = 0.35, battlemapBase64 = null, battlemapKey = null, sceneStaticKey = null, isAnimated = false, mode = "auto", force = false } = {}) => {
    const st = baseSegVision.status();
    if (!st.available) return { ok: true, available: false, detections: [] };
    const snap = platformService.getSnapshot(targetBoardId);
    // Hard server-side gate: when Figure detection is OFF, return 0 detections immediately!
    if (!force && snap?.baseDetectionOptions?.enabled === false) {
      return { ok: true, available: true, disabled: true, detections: [] };
    }
    const frame = cameraInput()?.latestFrame?.() ?? null;
    if (!frame?.jpeg?.length) return { ok: true, available: true, detections: [], reason: "no-camera-frame" };
    const map = getPlatformCameraCalibrationMap(targetBoardId);
    const phys = snap?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
    const unitScale = phys.unit === "cm" ? 1 / 2.54 : phys.unit === "mm" ? 1 / 25.4 : 1;
    const boardWIn = (Number(phys.width) || 44) * unitScale;
    const boardHIn = (Number(phys.height) || 30) * unitScale;

    const bm = snap?.battlemap ?? null;
    let battlemapPath = null;
    if (bm?.src && bm.mediaType !== "video" && /^\/config\/(?:battlemaps|boards\/assets)\/[\w .@()+-]+\.(?:png|jpe?g|webp)$/i.test(bm.src)) {
      const candidate = path.resolve(ROOT_DIR, bm.src.replace(/^\/+/, ""));
      if (candidate.startsWith(path.resolve(ROOT_DIR, "config")) && existsSync(candidate)) {
        battlemapPath = candidate;
      }
    }
    const snapSrc = snap?.config?.surface?.snapshotSrc;
    let tableRefPath = null;
    if (typeof snapSrc === "string" && /^\/config\/boards\/assets\/[\w.-]+\.(?:png|jpe?g|webp)$/i.test(snapSrc)) {
      const candidate = path.resolve(ROOT_DIR, snapSrc.replace(/^\/+/, ""));
      if (candidate.startsWith(path.resolve(ROOT_DIR, "config")) && existsSync(candidate)) {
        tableRefPath = candidate;
      }
    }
    const blackoutActive = Boolean(bm?.src && bm.blackoutBases !== false && snap?.baseDetectionOptions?.blackoutBases !== false);
    const prevBlackoutPolys = blackoutActive
      ? (snap?.detectedBases ?? []).map(b => {
        if (Array.isArray(b.polyNorm) && b.polyNorm.length >= 4) {
          return Array.isArray(b.holesNorm) && b.holesNorm.length
            ? { outer: b.polyNorm, holes: b.holesNorm }
            : b.polyNorm;
        }
        const rx = (Number(b.radiusIn) || 0.63) / Math.max(1, boardWIn);
        const ry = (Number(b.radiusIn) || 0.63) / Math.max(1, boardHIn);
        const pts = [];
        for (let k = 0; k < 16; k++) {
          const a = (Math.PI * 2 * k) / 16;
          pts.push([b.x + Math.cos(a) * rx, b.y + Math.sin(a) * ry]);
        }
        return pts;
      })
      : null;
    const prevBlackoutPadMm = blackoutActive
      ? Number(bm?.blackoutPaddingMm ?? snap?.baseDetectionOptions?.blackoutPaddingMm ?? 0.8)
      : 0;
    const fxBrushStrokes = (snap?.stamps ?? [])
      .filter(s => s?.kind === "fx-brush")
      .map(s => ({
        fxMode: s.fxMode === "erase" ? "erase" : "paint",
        points: Array.isArray(s.points) && s.points.length ? s.points : (s.center ? [s.center] : []),
        brushSizeIn: Number(s.brushSizeIn) || Number(s.radius) || 3,
      }))
      .filter(s => s.points.length > 0);
    const resolvedBmKey = battlemapKey || (bm?.src ? `${bm.src}|${bm.fit || "stretch"}|${bm.rotationDeg || 0}|${bm.brightness ?? 1}` : null);
    const resolvedStaticKey = sceneStaticKey || (bm?.src ? `${bm.src}|${bm.fit || "stretch"}|${bm.rotationDeg || 0}|${bm.brightness ?? 1}` : null);
    const isAnimatedScene = Boolean(
      isAnimated ||
      bm?.mediaType === "video" ||
      fxBrushStrokes.some(s => s.fxMode !== "erase") ||
      (snap?.fogOfWar?.enabled && snap.fogOfWar.effect && snap.fogOfWar.effect !== "solid"),
    );
    const effectiveMode = mode !== "auto" ? mode : ((bm?.src || battlemapBase64) ? "foreground-mask" : "auto");

    const raw = await baseSegVision.detectBasesFromJpeg(frame.jpeg, {
      mode: effectiveMode,
      grid: map?.grid ?? null,
      surface: map?.surface ?? null,
      boardWidthIn: boardWIn,
      boardHeightIn: boardHIn,
      conf,
      battlemapBase64: battlemapBase64 || null,
      battlemapKey: resolvedBmKey,
      sceneStaticKey: resolvedStaticKey,
      isAnimated: isAnimatedScene,
      fxBrushStrokes,
      battlemapPath,
      battlemapFit: bm?.fit || "stretch",
      battlemapRotationDeg: Number(bm?.rotationDeg) || 0,
      battlemapBrightness: Number.isFinite(Number(bm?.brightness)) ? Number(bm.brightness) : 1.0,
      tableRefPath,
      prevBlackoutPolys,
      prevBlackoutPadMm,
      fogOfWar: snap?.fogOfWar?.enabled ? snap.fogOfWar : null,
    });
    if (!raw?.ok) return raw;
    const projected = (!raw.alreadyProjected && map?.grid && map?.surface)
      ? projectDetectionsToBoard(raw.detections, map.grid, map.surface, boardWIn, boardHIn)
      : raw.detections;
    return {
      ok: true,
      available: true,
      provider: raw.provider,
      mode: raw.mode,
      elapsedMs: raw.elapsedMs,
      projected: Boolean(raw.alreadyProjected || (map?.grid && map?.surface)),
      detections: projected,
    };
  },
