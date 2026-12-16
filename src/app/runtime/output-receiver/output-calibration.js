export function bootOutputCalibration(liveSync) {
  const root = document.documentElement;
  const idle = "output-cursor-idle";
  const calibrating = "output-calibrating";
  let canvas;
  let current;
  let expiry;
  let cursorTimer;
  let calibrationTimer;

  function hideCursor() {
    root.classList.add(idle);
  }

  hideCursor();
  window.addEventListener("pointermove", event => {
    if (event.pointerType !== "mouse" || root.classList.contains(calibrating)) return;
    root.classList.remove(idle);
    clearTimeout(cursorTimer);
    cursorTimer = setTimeout(hideCursor, 1800);
  }, { passive: true });

  function clearPattern() {
    clearTimeout(expiry);
    canvas?.remove();
    canvas = null;
    current = null;
  }

  function finish() {
    clearPattern();
    clearTimeout(calibrationTimer);
    calibrationTimer = null;
    root.classList.remove(calibrating);
    window.dispatchEvent(new CustomEvent("tt-beamer:camera-high-res", { detail: { highRes: false } }));
  }

  liveSync.onDisconnect(finish);
  window.addEventListener("resize", finish);
  window.addEventListener("pagehide", finish);

  liveSync.onCalibrationPattern(async (pattern) => {
    if (!pattern || document.visibilityState !== "visible") return finish();
    clearPattern();
    if (!calibrationTimer || pattern.starting) {
      clearTimeout(calibrationTimer);
      calibrationTimer = setTimeout(finish, 120_000);
    }
    root.classList.add(calibrating);
    hideCursor();
    if (!pattern.scanMode) {
      window.dispatchEvent(new CustomEvent("tt-beamer:camera-high-res", { detail: { highRes: true } }));
    }
    if (pattern.starting) return;
    current = pattern;
    canvas = document.createElement("canvas");
    canvas.id = "auto-calibration-pattern";
    const width = window.innerWidth;
    const height = window.innerHeight;
    canvas.width = width;
    canvas.height = height;
    Object.assign(canvas.style, {
      position: "fixed", inset: "0", width: "100vw", height: "100vh",
      zIndex: "2147483647", background: "#000",
    });
    const context = canvas.getContext("2d");
    context.fillStyle = "#000";
    context.fillRect(0, 0, width, height);

    if (pattern.scanMode) {
      // Active 3D tabletop scan test pattern (dark, bright, stripes, or board-mapped checker)
      const evalGrid = (u, v) => {
        const g = pattern.grid;
        if (!g?.points?.length) return { x: u * width, y: v * height };
        let pts2d = g.points;
        if (!Array.isArray(pts2d[0])) {
          let maxR = 0, maxC = 0;
          for (const p of pts2d) {
            if (p.row > maxR) maxR = p.row;
            if (p.col > maxC) maxC = p.col;
          }
          const mat = Array.from({ length: maxR + 1 }, () => Array.from({ length: maxC + 1 }, () => ({ x: 0, y: 0 })));
          for (const p of pts2d) mat[p.row][p.col] = { x: p.x, y: p.y };
          pts2d = mat;
        }
        const rows = pts2d.length;
        const cols = pts2d[0].length;
        const gx = Math.max(0, Math.min(cols - 1.0001, u * (cols - 1)));
        const gy = Math.max(0, Math.min(rows - 1.0001, v * (rows - 1)));
        const c0 = Math.floor(gx);
        const r0 = Math.floor(gy);
        const fx = gx - c0;
        const fy = gy - r0;
        const p00 = pts2d[r0][c0];
        const p10 = pts2d[r0][c0 + 1];
        const p01 = pts2d[r0 + 1][c0];
        const p11 = pts2d[r0 + 1][c0 + 1];
        const x = (p00.x * (1 - fx) + p10.x * fx) * (1 - fy) + (p01.x * (1 - fx) + p11.x * fx) * fy;
        const y = (p00.y * (1 - fx) + p10.y * fx) * (1 - fy) + (p01.y * (1 - fx) + p11.y * fx) * fy;
        return { x: x * width, y: y * height };
      };
      const fillQuad = (u0, v0, u1, v1, color) => {
        const a = evalGrid(u0, v0);
        const b = evalGrid(u1, v0);
        const c = evalGrid(u1, v1);
        const d = evalGrid(u0, v1);
        context.fillStyle = color;
        context.beginPath();
        context.moveTo(a.x, a.y);
        context.lineTo(b.x, b.y);
        context.lineTo(c.x, c.y);
        context.lineTo(d.x, d.y);
        context.closePath();
        context.fill();
      };
      if (pattern.scanMode === "bright") {
        // Fill calibrated board area in crisp bright white so 3D buildings & figures cast crisp projector shadows
        const steps = 8;
        for (let r = 0; r < steps; r++) {
          for (let c = 0; c < steps; c++) {
            fillQuad(c / steps, r / steps, (c + 1) / steps, (r + 1) / steps, "#ffffff");
          }
        }
      } else if (pattern.scanMode === "stripes") {
        const cols = Math.max(8, Math.min(32, Number(pattern.cols) || 16));
        const sub = 8;
        for (let c = 0; c < cols; c++) {
          if (c % 2 !== 0) continue;
          for (let r = 0; r < sub; r++) {
            fillQuad(c / cols, r / sub, (c + 1) / cols, (r + 1) / sub, "#ffffff");
          }
        }
      } else if (pattern.scanMode === "checker") {
        const cols = Math.max(8, Math.min(32, Number(pattern.cols) || 16));
        const rows = Math.max(6, Math.min(24, Number(pattern.rows) || 10));
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            if ((r + c) % 2 === 0) {
              fillQuad(c / cols, r / rows, (c + 1) / cols, (r + 1) / rows, "#ffffff");
            }
          }
        }
      }
      document.body.append(canvas);
      expiry = setTimeout(finish, 6000);
      return;
    }

    context.fillStyle = "#fff";
    for (const point of pattern.points ?? []) {
      context.beginPath();
      const radius = Math.max(4, height * (pattern.points.length > 100 ? 6 : 8) / 1080);
      context.arc(point.x * width, point.y * height, radius, 0, Math.PI * 2);
      context.fill();
    }
    if (pattern.paths) {
      context.strokeStyle = "#fff";
      context.lineWidth = Math.max(2, height * 4 / 1080);
      context.lineJoin = "round";
      for (const path of pattern.paths) {
        context.beginPath();
        path.forEach((point, index) => context[index ? "lineTo" : "moveTo"](point.x * width, point.y * height));
        context.closePath();
        context.stroke();
      }
    }
    document.body.append(canvas);
    expiry = setTimeout(clearPattern, 11_000);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (current !== pattern) return;
    try {
      const response = await fetch("/api/calibration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "shown", id: pattern.id, step: pattern.step, width, height,
          clientId: liveSync.getCurrentClientId(),
        }),
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok && current === pattern) clearPattern();
    } catch {
      if (current === pattern) clearPattern();
    }
  });
}
