// ARCHIVED SNAPSHOT (v2.3.0) — RPG / Wargame Automatic Figure Blackout Mask Renderer
// Extracted from src/app/runtime/render/runtime-platform-overlay.js prior to v2.3.0 shelving.
// Manual Cutout stamps (kind === "cutout") remain active in runtime-platform-overlay.js.

function drawDetectedBasesAndBlackout(c, width, height, output, hasBattlemap) {
  const bases = snapshot?.detectedBases;
  if (!Array.isArray(bases) || !bases.length) return;
  const physicalSize = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const opts = snapshot?.baseDetectionOptions ?? {};
  const bm = snapshot?.battlemap ?? null;
  const wantBlackout = Boolean(hasBattlemap && bm?.blackoutBases !== false && opts.blackoutBases !== false);
  const padIn = toUnit(Number(bm?.blackoutPaddingMm ?? opts.blackoutPaddingMm ?? 0.8), "mm", "in");
  const padPxX = unitToBoard(padIn, "x", physicalSize, "in") * width;
  const padPxY = unitToBoard(padIn, "y", physicalSize, "in") * height;
  const padPx = Math.max(0, (padPxX + padPxY) * 0.5);
  const showRings = !output || opts.showBaseRingsOnProjector === true;

  for (const base of bases) {
    const cx = base.x * width;
    const cy = base.y * height;
    const hasPoly = Array.isArray(base.polyNorm) && base.polyNorm.length >= 4;
    const holes = Array.isArray(base.holesNorm) && base.holesNorm.length ? base.holesNorm : null;
    const rx = Math.max(6, unitToBoard(base.radiusIn, "x", physicalSize, "in") * width);
    const ry = Math.max(6, unitToBoard(base.radiusIn, "y", physicalSize, "in") * height);

    // 1. Battlemap Object Blackout: exact limb-accurate silhouette (with inner holes via evenodd!)
    // painted pure #000000 on projector so ZERO light hits figures, arms, weapons, or 3D terrain!
    if (wantBlackout) {
      c.save();
      if (hasPoly) {
        drawPolygonWithHolesPath(c, base.polyNorm, holes, width, height);
        if (output) {
          c.fillStyle = "#000000";
          c.fill("evenodd");
          if (padPx > 0.4) {
            drawPolygonPath(c, base.polyNorm, width, height);
            c.strokeStyle = "#000000";
            c.lineWidth = padPx * 2;
            c.lineJoin = "round";
            c.lineCap = "round";
            c.stroke();
          }
        } else {
          // On Dashboard, show a clean subtle mask contour without hiding the real figure in live camera!
          c.fillStyle = "rgba(2, 6, 23, 0.28)";
          c.fill("evenodd");
          c.strokeStyle = "rgba(56, 189, 248, 0.85)";
          c.lineWidth = 1.75;
          c.setLineDash([5, 3]);
          c.stroke();
        }
      } else {
        const brx = Math.max(8, unitToBoard(base.radiusIn + padIn, "x", physicalSize, "in") * width);
        const bry = Math.max(8, unitToBoard(base.radiusIn + padIn, "y", physicalSize, "in") * height);
        c.fillStyle = output ? "#000000" : "rgba(2, 6, 23, 0.30)";
        c.beginPath();
        c.ellipse(cx, cy, brx, bry, 0, 0, Math.PI * 2);
        c.fill();
        if (!output) {
          c.strokeStyle = "rgba(56, 189, 248, 0.75)";
          c.lineWidth = 1.6;
          c.setLineDash([4, 3]);
          c.stroke();
        }
      }
      c.restore();
    }

    // 2. Anonymous, clean contour / snap indicator (NO numbers, NO "Unit 1" labels!)
    if (showRings) {
      const isSnapTarget = !output && snapTargetFigureId === base.id;
      c.save();
      c.strokeStyle = isSnapTarget ? "#22d3ee" : (output ? "rgba(226, 232, 240, 0.65)" : "rgba(50, 211, 163, 0.88)");
      c.lineWidth = isSnapTarget ? 3.2 : 1.8;
      if (isSnapTarget) {
        c.shadowColor = "#22d3ee";
        c.shadowBlur = 12;
      }
      if (hasPoly) {
        drawPolygonWithHolesPath(c, base.polyNorm, holes, width, height);
        c.stroke();
      } else {
        c.beginPath();
        c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        c.stroke();
      }
      if (!output) {
        c.fillStyle = isSnapTarget ? "#ffffff" : "rgba(50, 211, 163, 0.9)";
        c.beginPath();
        c.arc(cx, cy, isSnapTarget ? 4 : 2.5, 0, Math.PI * 2);
        c.fill();
      }
      c.restore();
    }
  }
}
