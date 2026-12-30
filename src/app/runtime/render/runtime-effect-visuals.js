// coded effect visuals module.
//
// Owns drawEffectVisual — the dispatcher for coded (non-gif/mp4)
// room and outside effects: outside-space parallax star field,
// hull-flicker, intruder-alert pulse, power-outage, special-slime,
// special-scanning, heat (alias: generator-heat), city-workers.
//
// Dependencies injected via ctx:
//   state                   — for default boardId
//   canvas                  — HTMLCanvasElement
//   canvasCtx               — CanvasRenderingContext2D
//   getRoomLabelPosition    — returns {x, y} for room center
//   getRuntimeVisualCaps    — returns runtime density caps
//   clampOutsideSpeed       — clamp helper
//   flickerNoise            — noise function for flicker effects
(() => {
  let ctx = null;
  const outsideSpaceLayers = {
    standard: [
      { density: 32, speed: 130, size: 0.85, alpha: 0.14, wave: 0.006 },
      { density: 50, speed: 230, size: 1.1, alpha: 0.22, wave: 0.009 },
      { density: 68, speed: 360, size: 1.45, alpha: 0.32, wave: 0.012 },
    ],
    immersive: [
      { density: 46, speed: 190, size: 0.9, alpha: 0.16, wave: 0.008 },
      { density: 66, speed: 310, size: 1.2, alpha: 0.26, wave: 0.011 },
      { density: 82, speed: 470, size: 1.6, alpha: 0.38, wave: 0.014 },
      { density: 98, speed: 660, size: 2, alpha: 0.52, wave: 0.017 },
    ],
  };
  // Phase 58-w3.9s: cached soft-blob sprite for the snow bokeh flakes.
  // Built once (lazily) and blitted via drawImage — far cheaper than a
  // per-flake createRadialGradient + fill, which measurably dropped fps on
  // the projector (operator 2026-06-28: snow felt laggy). Static → keeps the
  // effect deterministic (same blit every client).
  let snowBlobSprite = null;

  const slimeLayouts = [
    {
      // Pooled residue with thick pockets and a few stretched strands.
      lobes: [
        [-0.32, -0.04, 0.54, 0.57], [-0.49, -0.38, 0.29, 0.27],
        [0.14, -0.12, 0.53, 0.45], [0.45, -0.19, 0.36, 0.23],
        [-0.04, 0.37, 0.47, 0.33], [-0.44, 0.39, 0.25, 0.22],
        [0.34, 0.25, 0.32, 0.16], [0.54, 0.35, 0.29, 0.13],
      ],
      pores: [
        [-0.55, -0.17, 0.06], [-0.34, 0.22, 0.10], [0, -0.29, 0.07],
        [0.23, -0.12, 0.064], [0.37, 0.08, 0.10], [0.52, 0.40, 0.049], [-0.15, 0.46, 0.052],
      ],
      depth: 0.31,
      bodyAlpha: 1,
      deposits: [
        [-0.13, -0.08, 0.90, 0.77, -0.20], [0.29, 0.21, 0.46, 0.36, 0.83],
        [0.30, -0.30, 0.27, 0.18, 0.37], [-0.32, 0.29, 0.24, 0.17, -0.91],
      ],
      // Paired deposits, curve bend and width of the joined film.
      connections: [
        [0, 1, -0.098, 0.074], [0, 2, -0.110, 0.046],
        [0, 3, 0.075, 0.047], [1, 2, 0.072, 0.039],
      ],
      blisters: [
        [-0.27, -0.14, 0.052], [-0.14, -0.02, 0.042], [-0.10, -0.19, 0.029],
        [-0.04, 0.07, 0.050], [0.28, 0.24, 0.042],
      ],
    },
    {
      // A ruptured sheet held up by thinner strands.
      lobes: [
        [-0.45, -0.31, 0.38, 0.39], [-0.12, -0.44, 0.43, 0.28],
        [0.36, -0.24, 0.43, 0.40], [0.33, 0.29, 0.30, 0.42],
        [-0.10, 0.41, 0.44, 0.30], [-0.49, 0.18, 0.34, 0.40],
        [-0.24, -0.06, 0.25, 0.18], [0.60, 0.11, 0.25, 0.17],
      ],
      pores: [
        [-0.10, 0.03, 0.24], [0.34, -0.27, 0.14], [-0.43, 0.26, 0.13],
        [-0.32, -0.25, 0.090], [0.27, 0.28, 0.11],
      ],
      depth: 0.21,
      bodyAlpha: 0.86,
      deposits: [
        [-0.07, 0.02, 0.86, 0.79, 0.23], [-0.37, -0.26, 0.22, 0.17, 0.8],
        [0.32, -0.21, 0.31, 0.24, -0.54], [0.30, 0.30, 0.20, 0.145, 1.69],
        [-0.24, 0.30, 0.27, 0.12, -1.13],
      ],
      connections: [
        [0, 1, -0.101, 0.038], [0, 2, 0.086, 0.057], [0, 4, -0.073, 0.046],
        [1, 2, -0.132, 0.036], [2, 3, -0.105, 0.042], [4, 3, 0.123, 0.035],
      ],
      blisters: [[-0.24, -0.12, 0.034], [0.09, -0.15, 0.028], [-0.15, 0.23, 0.034]],
    },
    {
      // Scattered clots and smears left along the floor.
      lobes: [
        [-0.34, -0.18, 0.47, 0.48], [-0.26, 0.24, 0.40, 0.39],
        [0.12, -0.03, 0.61, 0.31], [0.55, -0.20, 0.33, 0.17],
        [0.28, 0.30, 0.45, 0.13], [0.55, 0.07, 0.30, 0.10],
      ],
      pores: [[-0.33, 0.15, 0.087], [0.05, 0.07, 0.052], [0.34, -0.01, 0.070]],
      depth: 0.34,
      bodyAlpha: 0.96,
      deposits: [
        [-0.29, -0.14, 0.52, 0.40, -0.47], [-0.03, 0.18, 0.45, 0.36, 0.69],
        [0.27, -0.20, 0.33, 0.27, 1.81], [0.32, 0.15, 0.28, 0.20, 0.54],
        [-0.31, 0.28, 0.20, 0.14, -0.71], [0.15, 0.33, 0.18, 0.13, 2.22],
      ],
      connections: [
        [0, 1, -0.083, 0.064], [0, 4, 0.077, 0.047],
        [1, 3, 0.061, 0.055], [2, 3, -0.091, 0.043],
        [1, 5, 0.059, 0.042], [3, 5, 0.070, 0.037],
      ],
      blisters: [
        [-0.31, -0.13, 0.043], [-0.25, -0.15, 0.027], [-0.07, 0.21, 0.047],
        [0.26, -0.20, 0.032], [0.31, 0.15, 0.030],
      ],
    },
  ];
  const slimePoolTextures = new Map();
  const slimeScenes = new Map();
  let slimeBlisterTexture = null;

  function init(dependencies) {
    ctx = dependencies;
  }

  // ---- shared deterministic hash (Phase 58-w3.7w) ------------------
  // NO Math.random anywhere in the draw path: dashboard, /output and
  // the SSR tab must render pixel-identical frames for a given `age`
  // (they each run their own copy of this module). heatHash01 is the
  // classic sin-fract hash — stable for the small integer inputs used
  // here, so every client derives the same tables.
  // (Phase 58-w3.7x: the rising-ember particle table was removed
  // together with the ember layer — operator: embers break immersion.
  // Phase 58-w3.8f: the heat-shimmer streak table was removed together
  // with the shimmer layer — operator: the rising strips break the
  // look. heatHash01 stays — the city-workers tables below seed from
  // it.)
  function heatHash01(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }

  function slimeNoise(x, y) {
    const col = Math.floor(x);
    const row = Math.floor(y);
    const dx = x - col;
    const dy = y - row;
    const u = dx * dx * (3 - 2 * dx);
    const v = dy * dy * (3 - 2 * dy);
    const seed = col * 173 + row * 227;
    const top = heatHash01(seed) * (1 - u) + heatHash01(seed + 173) * u;
    const bottom = heatHash01(seed + 227) * (1 - u) + heatHash01(seed + 400) * u;
    return top * (1 - v) + bottom * v;
  }

  function buildSlimePoolTexture({ lobes, pores, depth, bodyAlpha }) {
    const body = document.createElement("canvas");
    const size = 120;
    body.width = size;
    body.height = size;
    const bodyCtx = body.getContext("2d");
    if (!bodyCtx) return null;

    // Pits and irregular contours break the sheen into small highlights.
    const relief = new Float32Array(size * size);
    const coverage = new Float32Array(size * size);
    const sediment = new Float32Array(size * size);
    for (let y = 1; y < size - 1; y += 1) {
      for (let x = 1; x < size - 1; x += 1) {
        const u = 2 * x / (size - 1) - 1;
        const v = 2 * y / (size - 1) - 1;
        const px = u + (slimeNoise(u * 5, v * 5) - 0.5) * 0.17;
        const py = v + (slimeNoise(u * 6 + 23, v * 6) - 0.5) * 0.17;
        let mound = 0;
        for (const [cx, cy, rx, ry] of lobes) {
          const dx = (px - cx) / rx;
          const dy = (py - cy) / ry;
          const lobe = Math.max(0, 1 - dx * dx - dy * dy);
          mound += lobe * lobe;
        }
        if (mound === 0) continue;
        let membrane = 1;
        for (const [cx, cy, radius] of pores) {
          const edge = (Math.hypot(px - cx, py - cy) - radius) * 18;
          membrane = Math.min(membrane, Math.max(0.05, Math.min(1, edge)));
        }
        const i = y * size + x;
        const film = Math.sqrt(mound);
        const mottling = slimeNoise(px * 15, py * 15 + 9);
        coverage[i] = Math.min(1, film * 5) * membrane;
        relief[i] = (film * depth + (mottling - 0.5) * 0.057) * coverage[i];
        sediment[i] = mottling;
      }
    }

    const bodyPixels = bodyCtx.createImageData(size, size);
    for (let y = 1; y < size - 1; y += 1) {
      for (let x = 1; x < size - 1; x += 1) {
        const i = y * size + x;
        const film = coverage[i];
        if (!film) continue;
        const nx = (relief[i - 1] - relief[i + 1]) * 17;
        const ny = (relief[i - size] - relief[i + size]) * 17;
        const normal = 1 / Math.hypot(nx, ny, 1);
        const diffuse = Math.max(0, (0.71 - 0.44 * nx - 0.54 * ny) * normal);
        const gloss = Math.pow(Math.max(0, (0.93 - 0.23 * nx - 0.28 * ny) * normal), 26);
        const tone = 14 + 28 * diffuse + 16 * sediment[i];
        const shine = (54 + 62 * sediment[i]) * gloss;
        const index = i * 4;
        bodyPixels.data[index] = tone + shine;
        bodyPixels.data[index + 1] = tone * 1.03 + shine;
        bodyPixels.data[index + 2] = tone * 0.72 + shine * 0.91;
        bodyPixels.data[index + 3] = film * bodyAlpha * (167 + 60 * sediment[i]);
      }
    }
    bodyCtx.putImageData(bodyPixels, 0, 0);
    return body;
  }

  function buildSlimeBlisterTexture() {
    const blister = document.createElement("canvas");
    const blisterSize = 40;
    blister.width = blisterSize;
    blister.height = blisterSize;
    const blisterCtx = blister.getContext("2d");
    if (!blisterCtx) return null;

    // A low, cloudy blister with a crooked highlight and a soft shadow.
    // Its texture moves with the membrane as the blister swells.
    const blisterPixels = blisterCtx.createImageData(blisterSize, blisterSize);
    for (let y = 0; y < blisterSize; y += 1) {
      for (let x = 0; x < blisterSize; x += 1) {
        const u = 2 * x / (blisterSize - 1) - 1;
        const v = 2 * y / (blisterSize - 1) - 1;
        const px = u + 0.12 * v * v;
        const py = v + 0.10 * u;
        const radius = Math.hypot(px, py);
        if (radius >= 1) continue;
        const dome = Math.sqrt(1 - radius * radius);
        const cloud = slimeNoise(u * 3.3 + 23, v * 3.3);
        const light = Math.max(0, 0.83 * dome - 0.27 * px - 0.49 * py);
        const gloss = Math.pow(Math.max(0, 0.86 * dome - 0.25 * px - 0.44 * py), 20);
        const tone = 12 + 47 * light + 28 * cloud;
        const shine = gloss * (176 + 64 * cloud);
        const index = (y * blisterSize + x) * 4;
        blisterPixels.data[index] = tone + shine;
        blisterPixels.data[index + 1] = tone * 1.04 + shine;
        blisterPixels.data[index + 2] = tone * 0.72 + shine * 0.94;
        blisterPixels.data[index + 3] = Math.min(1, (1 - radius) * 6) * (121 + 118 * dome);
      }
    }
    blisterCtx.putImageData(blisterPixels, 0, 0);
    return blister;
  }

  function slimeEase(start, end, value) {
    const t = Math.max(0, Math.min(1, (value - start) / (end - start)));
    return t * t * (3 - 2 * t);
  }

  function drawSlimeSpan(c, length, sag, from, to, startWidth, waist, endWidth) {
    const startX = length * from;
    const endX = length * to;
    const span = endX - startX;
    if (span < 0.002) return;
    const middle = (from + to) * 0.5;
    const middleX = length * middle;
    const startY = 2 * sag * from * (1 - from);
    const middleY = 2 * sag * middle * (1 - middle);
    const endY = 2 * sag * to * (1 - to);
    const crown = startX + span * 0.20;
    const shoulder = endX - span * 0.20;

    // The soft shoulders stay rooted in the pools while the middle of
    // the film swells and narrows.
    c.fillStyle = "rgba(65,65,46,0.88)";
    c.beginPath();
    c.moveTo(startX, startY - startWidth);
    c.bezierCurveTo(crown, middleY - startWidth, crown, middleY - waist,
      middleX, middleY - waist);
    c.bezierCurveTo(shoulder, middleY - waist, shoulder, middleY - endWidth,
      endX, endY - endWidth);
    c.quadraticCurveTo(endX + endWidth * 0.65, endY, endX, endY + endWidth);
    c.bezierCurveTo(shoulder, middleY + endWidth, shoulder, middleY + waist,
      middleX, middleY + waist);
    c.bezierCurveTo(crown, middleY + waist, crown, middleY + startWidth,
      startX, startY + startWidth);
    c.closePath();
    c.fill();

    // The reflection sits along the film, with softer edges at the roots.
    const shine = Math.min(0.010, waist * 0.34);
    c.strokeStyle = "rgba(159,160,130,0.66)";
    c.lineWidth = shine;
    c.lineCap = "round";
    c.beginPath();
    c.moveTo(startX + span * 0.15, startY * 0.66 + middleY * 0.34 - startWidth * 0.18);
    c.quadraticCurveTo(middleX, middleY * 1.36 - waist * 0.52,
      startX + span * 0.75, middleY * 0.58 + endY * 0.42 - endWidth * 0.17);
    c.stroke();
  }

  function drawSlimeConnection(c, time, connection) {
    const { source, target, phase, reach, contact, width } = connection;
    if (reach <= 0.015) return;
    const dx = target.pose.x - source.pose.x;
    const dy = target.pose.y - source.pose.y;
    const length = Math.hypot(dx, dy);
    if (length < 0.016) return;
    const sag = connection.bend * (1 - contact * 0.68)
      + Math.sin(time * connection.pace + connection.wobble) * (0.047 - contact * 0.028);
    const root = width * (0.37 + contact * 0.53);
    const waist = width * (0.047 + contact * 0.92);

    c.save();
    c.translate(source.pose.x, source.pose.y);
    c.rotate(Math.atan2(dy, dx));
    if (phase >= connection.meet && phase < connection.tear) {
      drawSlimeSpan(c, length, sag, 0, 1, root, waist, root * 0.81);
    } else {
      // Before contact and after the tear, the two sides can reach/recoil
      // independently. Neither arm crosses the break point.
      const broken = phase >= connection.tear;
      const pull = broken ? Math.pow(reach, 1.55) : reach;
      const left = connection.meetAt * pull;
      const right = (1 - connection.meetAt) * (broken ? reach : Math.pow(reach, 1.3));
      const tip = Math.min(0.003, width * 0.07);
      if (broken) c.globalAlpha *= 0.28 + reach * 0.72;
      drawSlimeSpan(c, length, sag, 0, left, root * reach, waist * reach, tip);
      drawSlimeSpan(c, length, sag, 1 - right, 1, tip, waist * reach, root * 0.81 * reach);
    }
    c.restore();
  }

  function updateSlimeGeometry(scene, time, size) {
    for (const deposit of scene.deposits) {
      const motion = time * deposit.pace + deposit.phase;
      const swell = Math.sin(motion);
      const spread = size * (1 - 0.23 * Math.exp(-Math.max(0, time - deposit.onset) * 1.5));
      const { pose } = deposit;
      pose.x = deposit.x + 0.036 * swell;
      pose.y = deposit.y + 0.023 * Math.sin(motion * 0.88);
      pose.width = deposit.width * spread * (1 + deposit.wobble * swell);
      pose.height = deposit.height * spread * (1 + deposit.wobble * 0.82 * Math.sin(motion * 1.64 + 0.9));
      pose.angle = deposit.angle + 0.09 * swell;
    }

    for (const connection of scene.connections) {
      const { source, target, meet, tear, recovery } = connection;
      const phase = ((time + connection.offset) % connection.period) / connection.period;
      const approach = slimeEase(0.07, meet, phase);
      connection.phase = phase;
      connection.reach = approach * (1 - slimeEase(tear, recovery, phase));
      connection.contact = slimeEase(meet, meet + 0.15, phase) * (1 - slimeEase(tear - 0.20, tear, phase));

      // The two deposits creep together, then pull away while the film
      // is still intact. Larger deposits move less than their neighbors.
      const tug = approach * (1 - slimeEase(tear - 0.27, tear, phase)) * 0.62;
      const sourceShare = target.width / (source.width + target.width);
      const pullX = (target.x - source.x) * tug;
      const pullY = (target.y - source.y) * tug;
      source.pose.x += pullX * sourceShare;
      source.pose.y += pullY * sourceShare;
      target.pose.x -= pullX * (1 - sourceShare);
      target.pose.y -= pullY * (1 - sourceShare);
      const bulge = 1 + connection.contact * 0.10;
      source.pose.width *= bulge;
      target.pose.width *= bulge;
    }

    for (const deposit of scene.deposits) {
      const { pose } = deposit;
      const dx = pose.x - deposit.x;
      const dy = pose.y - deposit.y;
      const limit = Math.max(1, Math.hypot(dx, dy) / 0.17);
      pose.x = deposit.x + dx / limit;
      pose.y = deposit.y + dy / limit;
    }
  }

  function getSlimeScene(boardId, roomId, instanceId) {
    const key = `${boardId}:${roomId}:${instanceId}`;
    const cached = slimeScenes.get(key);
    if (cached) return cached;

    // Live-sync shares the instance id with the projector. A restart can
    // pick a different layout while one playthrough stays deterministic.
    const seed = roomEffectSeed(key);
    const rand = salt => heatHash01(seed + salt * 17.31);
    const layout = slimeLayouts[Math.floor(rand(1) * slimeLayouts.length)];
    const deposits = layout.deposits.map(([x, y, width, height, angle], index) => {
      const salt = 10 + index * 8;
      const scale = 0.85 + rand(salt) * 0.29;
      return {
        x: x + (rand(salt + 1) - 0.5) * 0.051,
        y: y + (rand(salt + 2) - 0.5) * 0.051,
        width: width * scale,
        height: height * scale,
        angle: angle + (rand(salt + 3) - 0.5) * 0.48,
        phase: rand(salt + 4) * Math.PI * 2,
        pace: 0.52 + rand(salt + 5) * 0.66,
        wobble: 0.06 + rand(salt + 6) * 0.13,
        onset: rand(salt + 7) * 0.53,
        pose: {},
      };
    });
    const connections = layout.connections.map(([from, to, bend, width], index) => {
      const salt = 70 + index * 10;
      const period = 5.1 + rand(salt + 2) * 4.0;
      return {
        source: deposits[from],
        target: deposits[to],
        bend: bend * (0.70 + rand(salt) * 0.60),
        width: width * (0.82 + rand(salt + 1) * 0.43),
        period,
        offset: period * (index + rand(salt + 3)) / layout.connections.length,
        meet: 0.27 + rand(salt + 4) * 0.09,
        meetAt: 0.38 + rand(salt + 5) * 0.24,
        tear: 0.72 + rand(salt + 6) * 0.09,
        recovery: 0.92 + rand(salt + 7) * 0.068,
        pace: 1.1 + rand(salt + 8) * 1.6,
        wobble: rand(salt + 9) * Math.PI * 2,
        phase: 0,
        reach: 0,
        contact: 0,
      };
    });
    const blisters = layout.blisters.map(([x, y, radius], index) => {
      const salt = 140 + index * 4;
      const period = 3.1 + rand(salt) * 4.1;
      let owner = deposits[0];
      let distance = Infinity;
      for (const deposit of deposits) {
        const candidate = Math.hypot((x - deposit.x) / deposit.width, (y - deposit.y) / deposit.height);
        if (candidate < distance) {
          distance = candidate;
          owner = deposit;
        }
      }
      return {
        x, y, radius, owner,
        period,
        offset: rand(salt + 1) * period,
        seed: seed * 0.79 + salt * 3.19,
      };
    });
    const scene = {
      layout,
      direction: rand(2) < 0.5 ? -1 : 1,
      angle: (rand(3) - 0.5) * 1.12,
      deposits,
      connections,
      blisters,
    };
    if (slimeScenes.size >= 96) slimeScenes.delete(slimeScenes.keys().next().value);
    slimeScenes.set(key, scene);
    return scene;
  }

  function drawSlimeSeep(c, age, intensity, opacity, roomId, instanceId, centerX, centerY, width, height) {
    const strength = Math.max(0, Math.min(1.5, intensity));
    const alpha = c.globalAlpha * Math.max(0, Math.min(1, opacity)) * Math.min(1, strength);
    if (!alpha) return;

    const scene = getSlimeScene(ctx.state?.boardId ?? "", roomId, instanceId);
    let body = slimePoolTextures.get(scene.layout);
    if (!body) {
      body = buildSlimePoolTexture(scene.layout);
      if (!body) return;
      slimePoolTextures.set(scene.layout, body);
    }
    slimeBlisterTexture ??= buildSlimeBlisterTexture();
    const time = Number.isFinite(age) ? Math.max(0, age) : 0;
    const unit = Math.min(width, height);
    const aspect = Math.min(1.28, Math.max(width, height) / unit);
    const angle = (width < height ? Math.PI / 2 : 0) + scene.angle;
    const size = 0.87 + 0.13 * strength;
    updateSlimeGeometry(scene, time, size);
    c.save();
    c.globalAlpha = alpha;
    c.translate(centerX, centerY);
    c.rotate(angle);
    c.scale(unit * scene.direction * aspect, unit);

    for (const connection of scene.connections) {
      drawSlimeConnection(c, time, connection);
    }

    for (const { pose } of scene.deposits) {
      c.save();
      c.translate(pose.x, pose.y);
      c.rotate(pose.angle);
      c.drawImage(body, -pose.width * 0.5, -pose.height * 0.5, pose.width, pose.height);
      c.restore();
    }

    if (slimeBlisterTexture) {
      for (const blister of scene.blisters) {
        const elapsed = time + blister.offset;
        const cycle = Math.floor(elapsed / blister.period);
        const emergence = blister.seed + cycle * 29.71;
        // Each pocket can form at a slightly different spot and take
        // a different share of its cycle to swell and sink back.
        const duration = 0.58 + heatHash01(emergence) * 0.36;
        const phase = (elapsed % blister.period) / blister.period / duration;
        if (phase >= 1) continue;
        const rise = Math.min(1, phase / (0.58 + 0.20 * heatHash01(emergence + 9)));
        const collapse = Math.min(1, (1 - phase) * 6);
        const swelling = rise * rise * (3 - 2 * rise);
        const radius = blister.radius * (0.68 + 0.57 * heatHash01(emergence + 17));
        const bubbleSize = radius * (0.50 + 0.99 * swelling) * (0.51 + 0.49 * collapse);
        const dx = (heatHash01(emergence + 27) - 0.5) * 0.064;
        const dy = (heatHash01(emergence + 33) - 0.5) * 0.052;
        const cx = blister.x + blister.owner.pose.x - blister.owner.x + dx
          + Math.sin(time * 1.43 + blister.offset) * 0.018;
        const cy = blister.y + blister.owner.pose.y - blister.owner.y + dy
          + Math.cos(time * 1.17 + blister.offset) * 0.012;
        c.globalAlpha = alpha * collapse * Math.min(1, phase * 12);
        c.drawImage(slimeBlisterTexture, cx - bubbleSize, cy - bubbleSize * 0.76, bubbleSize * 2, bubbleSize * 1.52);
      }
    }
    c.restore();
  }

  // ---- city-workers tables (Phase 58-w3.7y, per-room w3.7z) --------
  // Tiny top-down inhabitants for the Frostpunk crater city. Same
  // determinism contract as the heat tables above: every per-figure
  // parameter is derived from PURE seeded hashes (heatHash01), so all
  // clients (dashboard, /output, SSR tab) derive identical figures and
  // identical positions for a given `age`. NO Math.random in the draw
  // path.
  //
  // Phase 58-w3.7z (operator feedback): figures used to be seeded by
  // FIGURE INDEX only, so a cluster start rendered the SAME scene in
  // every room. Scenes are now seeded by (room id × figure index):
  // each room gets its own anchor layout, population scale, cycle
  // offsets and group event — different rooms look different, while
  // the same room still renders identically on dashboard, /output and
  // SSR (room ids come from the shared board catalog). Scenes are
  // memoized per room id; the cache is bounded and rebuilt cheaply.
  //
  // Behaviour model: each figure lives on a slow repeating cycle —
  // a long off-stage ("indoors") stretch, then fade in at the first
  // anchor, alternate WORK (stationary, rhythmic tool jitter) and
  // WALK (slow trudge to the next anchor) segments through 2-4
  // seeded anchor points, then fade out. Hidden fractions + phase
  // offsets are staggered so usually only a couple of figures are
  // visible and 0-2 are actually moving — "hin und wieder", not an
  // ant farm. Some rooms additionally get a GROUP event (w3.7z):
  // 2-4 figures sharing one route with per-member anchor scatter and
  // slightly lagged phases, so they trudge loosely together and
  // disperse around the work spots.
  // Phase 58-w3.8s: raised 12 → 24 so the "Anzahl Bewohner" control's
  // doubled max can actually render. Slots 12-23 are generated
  // deterministically by index (rh() keys on index, not array length),
  // so indices 0-11 stay byte-identical and default scenes are
  // unchanged; idle slots above figureCount skip rendering (envelope
  // loop `continue`).
  const WORKER_MAX = 24;
  const WORKER_SCENE_CACHE = new Map();
  const WORKER_SCENE_CACHE_MAX = 96;

  // ---- per-figure appearance variants (Phase 58-w3.8c) -------------
  // Operator: "Varianz in den verschiedenen Figuren … Lampen, unter-
  // schiedliche Klamotten". Every variant axis is seeded ONCE per
  // (room × figure) in getWorkerScene — a figure keeps its coat,
  // build, head shape, lantern and load for its whole life, across
  // cycles and across clients (same determinism contract as above).
  //
  // Coat palette: Frostpunk survivors — ALL entries dark and heavily
  // desaturated (cold greys, brown-greys, blue-greys, near-black
  // faded reds/greens). The crowd must stay grim; variance reads as
  // "different worn coats", never as colour.
  // Phase 58-w3.8j — dark-style on-black luminance lift. Operator: the
  // normal (dark) variant is choppy ("abgehackt") in /output while the
  // lit variant runs smooth. A/B evidence (same rooms, identical
  // deterministic figure trajectories replayed via startedAtEpochMs):
  // the SSR-tab canvas animates continuously in both styles, but the
  // historical near-black palette (channels 7-36, body alpha ≤0.82)
  // produced frame-to-frame deltas of only ~2-10 luma — below the
  // x264 dead-zone in dark flat regions, so the encoder SKIPPED the
  // motion until the accumulated delta forced an update (stall→pop =
  // choppy; consumer stall fraction 0.56 vs 0.16 lit in the same
  // window). Content-side fix: every dark-style paint constant is
  // lifted ×WORKER_DARK_LIFT at module load — the motion that reaches
  // the consumer now carries 25-80 luma instead of 2-10 and the
  // measured consumer stall fraction drops in every room (lantern
  // rooms 0.22 → 0.08; pure-silhouette rooms improve less — the
  // sub-pixel trudge of a 3-px near-black figure is inherently hard
  // on any encoder). 2.0 was tried first and only registered
  // canvas-side; 3.0 is the measured knee — beyond it the figures
  // stop reading as silhouettes (peak lifted channel is already
  // 108/255 on the brightest coat) for little further gain. The dark
  // style stays clearly dark against the bright board art on the
  // dashboard; the "Beleuchtet (Beamer)" style remains the
  // projector-RECOMMENDED setting (the style labels name the target
  // device for exactly this reason).
  const WORKER_DARK_LIFT = 3.0;
  function liftDarkRGB(rgbStr) {
    return rgbStr
      .split(",")
      .map((ch) => Math.min(255, Math.round(Number(ch.trim()) * WORKER_DARK_LIFT)))
      .join(", ");
  }
  // Phase 58-w3.8w "Helligkeit der Kleidung": scale an "r, g, b" string
  // by a luminance multiplier, clamped to [0,255]. mul === 1 returns the
  // SAME string (the seed strings are already integers, so a ×1 round-
  // trip is byte-identical) — the default clothing-brightness keeps every
  // coat render unchanged. The 7-tint variance is preserved: each channel
  // scales proportionally, so the palette only shifts in overall lightness.
  function scaleRGBString(rgbStr, mul) {
    if (mul === 1) return rgbStr;
    return rgbStr
      .split(",")
      .map((ch) => String(Math.max(0, Math.min(255, Math.round(Number(ch.trim()) * mul)))))
      .join(", ");
  }
  // Historical (pre-w3.8j) seed palette — kept verbatim so the lift is
  // a single documented factor on top of the operator-approved tints.
  const WORKER_COAT_PALETTE_DARK_BASE = [
    "15, 19, 27",  // cold near-black blue (the original silhouette)
    "24, 26, 31",  // ash grey
    "28, 23, 17",  // brown-grey, worn leather
    "14, 21, 31",  // deep blue-grey
    "36, 20, 18",  // desaturated dark red (faded signal coat)
    "20, 27, 21",  // desaturated dark green (old uniform)
    "23, 20, 26",  // dusty violet-grey
  ];
  const WORKER_COAT_PALETTE = WORKER_COAT_PALETTE_DARK_BASE.map(liftDarkRGB);
  // Lit coat palette (Phase 58-w3.8e, "city-workers-lit"): the SAME
  // seven survivor tints index-for-index, lifted ~4-5× in luminance
  // for the physical projector. The beamer maps pure black to zero
  // light, so the near-black palette above is invisible on the board
  // — these mid-dark desaturated greys/blue-greys/brown-greys stay
  // grim but clearly read above black. Stored as [r,g,b] arrays so
  // the lit draw path can derive head/underside/highlight shades
  // numerically; figures pick by the SAME seeded coatIdx, so a
  // figure wears the "same" coat in both render styles.
  const WORKER_COAT_PALETTE_LIT = [
    [130, 144, 170], // cold blue-grey
    [146, 151, 160], // ash grey
    [162, 146, 124], // brown-grey, worn leather
    [122, 142, 170], // deep blue-grey
    [174, 136, 126], // desaturated red (faded signal coat)
    [132, 151, 136], // desaturated green (old uniform)
    [151, 143, 160], // dusty violet-grey
  ];
  // Derived per-coat shades for the lit style, computed ONCE at module
  // load (pure math — same determinism contract as the seed tables):
  //   coat        — the body fill,
  //   under       — darker-than-coat underside shading (replaces the
  //                 pure-black drop shadow, which adds nothing on the
  //                 beamer's black background),
  //   highlight   — cold top-light on the shoulders, biased blue,
  //   hood        — hood blob a touch lighter than the coat,
  //   hoodOpening — hood-opening crescent, darker than the hood but
  //                 well above black so the head still reads,
  //   cap         — bare-head dot. Phase 58-w3.8w rebalance: on the
  //                 beamer the old near-white cap (≈0.42 toward 212) made
  //                 every figure read as "a roaming white dot" and out-
  //                 shone the lantern. The cap now sits only SLIGHTLY
  //                 above the coat (×1.08, capped) — in coat-range, never
  //                 a hotspot — so the brightest element on a carrier is
  //                 the warm lantern, and a non-carrier reads as a dim
  //                 figure rather than a white dot.
  const WORKER_LIT_COATS = WORKER_COAT_PALETTE_LIT.map(([r, g, b]) => ({
    coat: `${r}, ${g}, ${b}`,
    under: `${Math.round(r * 0.42)}, ${Math.round(g * 0.42)}, ${Math.round(b * 0.42)}`,
    highlight: `${Math.round(r + (200 - r) * 0.40)}, ${Math.round(g + (214 - g) * 0.40)}, ${Math.round(b + (236 - b) * 0.40)}`,
    hood: `${Math.min(255, Math.round(r * 1.16 + 6))}, ${Math.min(255, Math.round(g * 1.16 + 6))}, ${Math.min(255, Math.round(b * 1.16 + 6))}`,
    hoodOpening: `${Math.round(r * 0.48)}, ${Math.round(g * 0.48)}, ${Math.round(b * 0.48)}`,
    cap: `${Math.min(255, Math.round(r * 1.08))}, ${Math.min(255, Math.round(g * 1.08))}, ${Math.min(255, Math.round(b * 1.08))}`,
  }));
  // Loads are size-gated AT DRAW TIME: below these silhouette lengths
  // a sled / bundle is sub-3-px mush that muddies the figure, so the
  // load geometry (and the sled's wider trail) simply isn't rendered
  // on small tiles — the figure stays a plain walker there. The
  // slower loaded pace is seeded into the cycle timing and therefore
  // applies at every size (harmless: it just reads as a tired
  // walker), keeping scene timing independent of canvas metrics.
  // Tuned against the live Frostpunk catalog: its 133 px ring tiles
  // give baseFigLen 3.325 — a 3.4 gate silenced every sled-seeded
  // figure on the whole board, 3.2 lets average-build carriers
  // through while still dropping the smallest tiles/builds.
  const WORKER_SLED_MIN_PX = 3.2;
  const WORKER_BUNDLE_MIN_PX = 2.8;

  // FNV-1a over the room-id string → 32-bit uint, folded into the
  // sin-hash domain. Pure string math — stable across clients.
  function roomEffectSeed(roomKey) {
    let h = 2166136261;
    const s = String(roomKey);
    for (let idx = 0; idx < s.length; idx += 1) {
      h ^= s.charCodeAt(idx);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % 100000;
  }

  // Polar anchor offsets around the room centroid in unit-disc coords
  // (scaled by the half-extents at draw time). Radius biased to
  // centroid-plus-ring: workers cluster around the generator /
  // building footprint, not the polygon rim.
  // Phase 58-w3.8w "Mitte aussparen": when an exclusion radius is set
  // (>0, unit-disc fraction of the half-extent), every anchor radius is
  // clamped to sit OUTSIDE the zone (+ a small margin) so figures never
  // anchor on the central generator. Paths route around the zone via a
  // radial push in workerWalkPoint. excludeR=0 (default/off) leaves the
  // historical 0.16..0.76 band untouched — byte-identical.
  function buildWorkerAnchors(rh, base, count, excludeR = 0, offX = 0, offY = 0, anchorMargin = 0.05) {
    const minRad = excludeR > 0 ? excludeR + anchorMargin : 0;
    return Array.from({ length: count }, (_, k) => {
      const seed = base + k * 7;
      const ang = rh(seed + 2003) * Math.PI * 2;
      const rad = Math.max(minRad, 0.16 + rh(seed + 3001) * 0.6); // 0.16..0.76
      let x = Math.cos(ang) * rad;
      let y = Math.sin(ang) * rad;
      // Phase 58-w3.9b: the exclusion zone can be shifted off the
      // centroid (offX/offY, unit-disc). Push any anchor that landed
      // inside the shifted zone back out to its boundary (radially from
      // the shifted centre). offX=offY=0 skips this → byte-identical.
      if (excludeR > 0 && (offX !== 0 || offY !== 0)) {
        const dx = x - offX;
        const dy = y - offY;
        const d = Math.hypot(dx, dy);
        if (d > 1e-4 && d < excludeR + anchorMargin) {
          const s = (excludeR + anchorMargin) / d;
          x = offX + dx * s;
          y = offY + dy * s;
        }
      }
      return [x, y];
    });
  }

  // Phase 58-w3.9b "constant pace along the ring": the trudge time
  // budget (v1.2.32) was computed from straight anchor-to-anchor chord
  // lengths, but workerWalkPoint radially re-routes any sample that
  // would cut through the exclusion zone onto the circle boundary — so
  // the ACTUAL traversed arc is longer than the budgeted chord and the
  // figure raced along the ring ("sausen"). This integrates the real
  // re-routed path length (same geometric push as workerWalkPoint, sans
  // the sub-1% meander) so the budget matches what the figure walks and
  // the wading speed stays constant on the ring. excludeR=0 returns the
  // plain chord → byte-identical to the historical timing.
  function workerLegLength(a, b, excludeR = 0, offX = 0, offY = 0) {
    const straight = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-4;
    if (!(excludeR > 0)) return straight;
    const N = 32;
    let px0 = a[0];
    let py0 = a[1];
    let total = 0;
    for (let s = 1; s <= N; s += 1) {
      const p = s / N;
      let px = a[0] + (b[0] - a[0]) * p;
      let py = a[1] + (b[1] - a[1]) * p;
      const dx = px - offX;
      const dy = py - offY;
      const d = Math.hypot(dx, dy);
      if (d > 1e-4 && d < excludeR) {
        const sc = excludeR / d;
        px = offX + dx * sc;
        py = offY + dy * sc;
      }
      total += Math.hypot(px - px0, py - py0);
      px0 = px;
      py0 = py;
    }
    return total || 1e-4;
  }

  // ---- trudging pace parametrization (Phase 58-w3.8b) --------------
  // Operator feedback: figures moved "like a fly / at double speed".
  // Walk timing is now derived from PATH LENGTH at a constant per-
  // figure trudge speed (unit-disc units per second; 1 unit = the
  // room half-extent), so every leg moves at the same slow wading
  // pace regardless of leg length and px/s scales with polygon size.
  // On a ~133 px tile (halfW ≈ 66.5 px) the easing peak is
  // ≈ 1.3 × trudgeSpeed × halfW ≈ 3.5-4.0 px/s — an anchor-to-anchor
  // leg of ~0.7 units takes ~15-18 s, long legs up to ~30 s. The
  // speed knob scales `age` exactly ONCE (runtime-draw-loop.js
  // w3.8b fix), so speed=2 → all durations halve, linearly.
  //
  // w3.8d (operator: "die 'ganz schnellen' sind immer noch etwas zu
  // unrealistisch schnell"): the TOP of the band is capped — span
  // 0.014 → 0.006 — so the fastest figures peak ≈ 4.0-4.5 px/s on the
  // 133 px hex while the slowest stay where they were. The easing
  // peak factor is also softened (see workerWalkProgress).
  const WORKER_TRUDGE_SPEED_MIN = 0.040; // unit-disc units / second
  const WORKER_TRUDGE_SPEED_SPAN = 0.005;

  // Per-leg length fractions of the total route — workerPoseAt
  // distributes the walk time budget by these so the trudge speed is
  // uniform across legs (the old equal-split made short legs crawl
  // and long legs sprint).
  function workerLegShares(anchors, excludeR = 0, offX = 0, offY = 0) {
    const shares = [];
    let total = 0;
    for (let k = 0; k < anchors.length - 1; k += 1) {
      // w3.9b: ACTUAL re-routed arc length (incl. the detour around the
      // exclusion ring), not the straight chord — keeps the wading pace
      // constant along the ring. excludeR=0 → plain chord (unchanged).
      const len = workerLegLength(anchors[k], anchors[k + 1], excludeR, offX, offY);
      shares.push(len);
      total += len;
    }
    for (let k = 0; k < shares.length; k += 1) shares[k] /= total;
    return { shares, totalLen: total };
  }

  // Derive the cycle layout from REAL durations instead of seeding an
  // arbitrary cycleDur: walking time = route length / trudge speed,
  // plus seconds-denominated work stops and an off-stage stretch.
  function workerCycleTiming(anchors, { trudgeSpeed, workDurPerStop, hiddenDur, excludeR = 0, offX = 0, offY = 0 }) {
    const { shares, totalLen } = workerLegShares(anchors, excludeR, offX, offY);
    const walkDur = totalLen / trudgeSpeed;
    const workDur = workDurPerStop * anchors.length;
    const activeDur = walkDur + workDur;
    const cycleDur = activeDur + hiddenDur;
    return {
      cycleDur,
      hiddenFrac: hiddenDur / cycleDur,
      walkShare: walkDur / activeDur,
      legShares: shares,
    };
  }

  // Group-frequency presets (Phase 58-w3.8i "Gruppen"): prob is the
  // per-room chance of a group event existing at all, hiddenBase/Span
  // the seconds the group stays off-stage between appearances. The
  // "normal" row carries the EXACT historical constants (0.55 / 70+70)
  // so default definitions keep rendering identically.
  const WORKER_GROUP_TUNING = {
    off: { prob: 0, hiddenBase: 70, hiddenSpan: 70 },
    rare: { prob: 0.30, hiddenBase: 110, hiddenSpan: 90 },
    normal: { prob: 0.55, hiddenBase: 70, hiddenSpan: 70 },
    frequent: { prob: 0.85, hiddenBase: 35, hiddenSpan: 40 },
  };

  function normalizeWorkerGroupsOption(value) {
    return Object.prototype.hasOwnProperty.call(WORKER_GROUP_TUNING, value) ? value : "normal";
  }

  // Phase 58-w3.8i: the scene is now parametrized by the merged
  // effect's per-definition options that affect SEEDING (group
  // frequency, lantern share). They join the cache key — the cache
  // stays bounded and deterministic; same options ⇒ same scene on
  // every client. Defaults reproduce the historical constants
  // byte-for-byte (groups "normal", lanternShare 30 ⇒ bias
  // 0.22 + rh·0.16 exactly).
  function getWorkerScene(roomKey, sceneOpts = null) {
    const groupsOpt = normalizeWorkerGroupsOption(sceneOpts?.groups);
    const lanternShareRaw = Number(sceneOpts?.lanternShare);
    const lanternShare = Number.isFinite(lanternShareRaw)
      ? Math.max(0, Math.min(100, lanternShareRaw))
      : 30;
    // Phase 58-w3.8w center exclusion — affects SEEDING (anchor radii),
    // so it joins the cache key. excludeR is a unit-disc fraction
    // (0..0.60); 0 = off = historical anchors. The cache stays bounded
    // and deterministic; default "::0" reproduces the historical scene
    // byte-for-byte.
    const excludeR = sceneOpts?.centerExclusion === true
      ? Math.max(0, Math.min(0.6, Number(sceneOpts?.centerExclusionRadius) / 100 || 0))
      : 0;
    // Phase 58-w3.9b: exclusion-zone centre offset (unit-disc fraction of
    // the half-extent; ±0.50 from ±50%). Joins the cache key — it changes
    // anchor seeding / path detours. Defaults (0/0) reproduce the w3.8w
    // scene byte-for-byte.
    // w3.9c: the "Ring anzeigen" toggle no longer influences SEEDING at
    // all — avoidance is now ALWAYS natural (per-figure varied clearance,
    // anchors well clear of the zone). The toggle only gates a drawn ring
    // primitive at draw time, so it is NOT part of the scene cache key.
    const offX = excludeR > 0
      ? Math.max(-0.5, Math.min(0.5, Number(sceneOpts?.exclusionOffsetX) / 100 || 0))
      : 0;
    const offY = excludeR > 0
      ? Math.max(-0.5, Math.min(0.5, Number(sceneOpts?.exclusionOffsetY) / 100 || 0))
      : 0;
    const cacheKey = `${roomKey}::${groupsOpt}::${lanternShare}::${excludeR}::${offX}::${offY}`;
    const cached = WORKER_SCENE_CACHE.get(cacheKey);
    if (cached) return cached;
    const seedBase = roomEffectSeed(roomKey) * 0.6180339887; // golden-ratio spread
    const rh = (n) => heatHash01(n + seedBase);

    // Per-room lantern density (w3.8c, parametrized in w3.8i): the
    // "Laternen-Anteil" option shifts the whole band; the seeded ±8%
    // per-room jitter stays — some rooms read as a lit work detail,
    // others as a dark shift. At the 30% default this is the exact
    // historical 0.22 + rh·0.16 band.
    // Integer arithmetic before the division so the 30% default yields
    // EXACTLY the historical 0.22 + rh·0.16 (30/100 - 0.08 differs in
    // the last float bit and would break the byte-identity contract).
    const lanternBias = Math.max(0, Math.min(1, (lanternShare - 8) / 100 + rh(14021) * 0.16));

    // Group event (w3.7z, frequency option w3.8i): "normal" gives
    // roughly half the rooms one — 2-4 figures sharing a leader
    // route. Figure 0 is always a single, so even the smallest
    // population mixes singles and group members.
    const groupTuning = WORKER_GROUP_TUNING[groupsOpt];
    const hasGroup = groupTuning.prob > 0 && rh(13007) < groupTuning.prob;
    const groupSize = hasGroup ? 2 + Math.floor(rh(13013) * 3) : 0; // 2..4
    const GROUP_START = 1;
    // w3.9c "natural avoidance, no rim-hugging": anchors are ALWAYS pushed
    // onto a band well clear of the zone (proportional margin) so figures
    // spread away from the centre and most legs never come near it — this
    // no longer depends on whether a ring is drawn. The margin scales with
    // the zone (excludeR·0.40 + 0.06) so it always sits OUTSIDE every
    // figure's varied detour radius (max excludeR·1.34, see figSnapR below)
    // — anchors are never re-pushed by a detour. excludeR=0 keeps the
    // historical 0.05 (unused: minRad=0) → byte-identical when off.
    const anchorMargin = excludeR > 0 ? excludeR * 0.40 + 0.06 : 0.05;
    // w3.9c: the whole group detours the zone at ONE seeded clearance
    // radius (1.06–1.34× the true radius) so members stay loosely together
    // yet never trace the exact rim. Singles each get their own (below).
    const groupSnapR = excludeR > 0 ? excludeR * (1.06 + rh(15601) * 0.28) : 0;
    let groupAnchors = null;
    let groupCycle = null;
    if (hasGroup) {
      groupAnchors = buildWorkerAnchors(rh, 901, 2 + Math.floor(rh(15101) * 2), excludeR, offX, offY, anchorMargin); // 2..3 stops
      // Shared timing derived from the LEADER route length (w3.8b) so
      // the whole group trudges at the same slow pace and stays loosely
      // together; see the trudge-speed parametrization below. The arc
      // budget uses groupSnapR so the pace stays constant on the detour.
      groupCycle = workerCycleTiming(groupAnchors, {
        trudgeSpeed: WORKER_TRUDGE_SPEED_MIN + rh(15203) * WORKER_TRUDGE_SPEED_SPAN,
        workDurPerStop: 9 + rh(15211) * 7,
        // Off-stage stretch from the frequency preset — "normal"
        // keeps the historical 70-140 s ("group events stay
        // occasional"), "rare"/"frequent" stretch/compress it.
        hiddenDur: groupTuning.hiddenBase + rh(15401) * groupTuning.hiddenSpan,
        excludeR: groupSnapR, offX, offY,
      });
      groupCycle.phase = rh(15307);
    }

    const figures = Array.from({ length: WORKER_MAX }, (_, i) => {
      const inGroup = hasGroup && i >= GROUP_START && i < GROUP_START + groupSize;
      // Appearance variants (w3.8c) — decided up-front because the
      // sled load feeds the cycle timing below (loaded = slow end of
      // the trudge band). The SLED rolls first: it is much rarer than
      // the lantern (which would otherwise eat most low-index singles
      // and leave whole boards sled-free — observed on the live
      // Frostpunk catalog). Lanterns: singles roll against the room's
      // lanternBias; in a group only the LEADER may carry (reduced
      // odds) so a group never reads as a lantern parade. Loads stay
      // on singles (group timing is shared) and never combine with a
      // lantern — both hands occupied reads wrong at this scale.
      const hasSled = !inGroup && rh(i + 18061) < 0.14;
      const hasLantern = !hasSled && (inGroup
        ? (i === GROUP_START && rh(i + 11003) < lanternBias * 0.7)
        : rh(i + 11003) < lanternBias);
      // w3.8d: bundles gated to singles too (the comment above always
      // promised this) — group timing ignores the loaded slow-down, so
      // a loaded group member would walk faster than loaded singles.
      const hasBundle = !inGroup && !hasSled && !hasLantern && rh(i + 18071) < 0.18;
      // Coat pick (w3.8c, factored out in w3.8e): the seeded index is
      // kept on the figure so the "city-workers-lit" render style can
      // map the SAME pick into its lifted palette — one engine, two
      // palettes.
      const coatIdx = Math.floor(rh(i + 18001) * WORKER_COAT_PALETTE.length)
        % WORKER_COAT_PALETTE.length;
      // w3.9c: per-figure detour radius — the heart of the "no rim-hugging"
      // fix. EVERY single routes around the zone at its OWN seeded clearance
      // (1.06–1.34× the true radius), so no two figures trace the same
      // circle and nobody walks the precise rim; the old code snapped every
      // crossing path onto the EXACT boundary (excludeR), which made the
      // workers conspicuously circle the centre. The band stays ≥ the true
      // zone (centre always clear) and < anchorMargin (anchors untouched).
      // Group members share groupSnapR so they detour together. This is now
      // independent of whether a ring is drawn.
      const figSnapR = excludeR > 0
        ? (inGroup ? groupSnapR : excludeR * (1.06 + rh(i + 21001) * 0.28))
        : 0;
      let anchors;
      let cycleDur;
      let phase;
      let hiddenFrac;
      let walkShare;
      let legShares;
      if (inGroup) {
        const member = i - GROUP_START;
        // Member route = leader route + small per-anchor scatter, so
        // the walk legs run loosely parallel (no formation lockstep)
        // and the group naturally disperses around each work spot.
        anchors = groupAnchors.map((a, k) => {
          const sa = rh(i * 311 + k * 41 + 16001) * Math.PI * 2;
          const sr = 0.035 + rh(i * 311 + k * 41 + 16007) * 0.075;
          let ax = a[0] + Math.cos(sa) * sr;
          let ay = a[1] + Math.sin(sa) * sr;
          // Scatter must not push a member anchor back into the (possibly
          // offset) zone — clamp radially from the shifted centre.
          if (excludeR > 0) {
            const dx = ax - offX;
            const dy = ay - offY;
            const d = Math.hypot(dx, dy);
            if (d > 1e-4 && d < excludeR + anchorMargin) {
              const s = (excludeR + anchorMargin) / d;
              ax = offX + dx * s;
              ay = offY + dy * s;
            }
          }
          return [ax, ay];
        });
        cycleDur = groupCycle.cycleDur;
        // Tiny per-member phase lag — they arrive within a couple of
        // seconds of each other instead of marching in sync.
        phase = (groupCycle.phase + member * 0.006 + rh(i + 16101) * 0.010) % 1;
        hiddenFrac = groupCycle.hiddenFrac;
        // w3.8d: the member's walk budget is scaled by its OWN route
        // length over the leader's, so every member moves at exactly
        // the shared group trudge speed. The old shared walkShare let
        // a scatter-stretched member route run up to ~2× the leader
        // pace (the v1.2.31 speed outliers were ALL group members).
        // Work stops absorb the few-% difference; segment boundaries
        // shift slightly per member — welcome, no formation lockstep.
        const memberRoute = workerLegShares(anchors, groupSnapR, offX, offY);
        const leaderRoute = workerLegShares(groupAnchors, groupSnapR, offX, offY);
        walkShare = Math.min(
          0.9,
          groupCycle.walkShare * (memberRoute.totalLen / leaderRoute.totalLen),
        );
        legShares = memberRoute.shares;
      } else {
        anchors = buildWorkerAnchors(rh, 101 + i * 97, 2 + Math.floor(rh(i + 1009) * 3), excludeR, offX, offY, anchorMargin);
        // w3.8b: cycle derived from durations — slow wading pace,
        // long heavy work stops, long off-stage stretches. Typical
        // cycle lands at ~110-220 s @ speed 1 (was 38-72 s).
        // w3.8c: sled-pullers walk at the slow end of the trudge band
        // (hauling through snow) — span compressed to the bottom 30%.
        // w3.8d: bundle-carriers compressed too (bottom 55%) — loaded
        // figures must never be among the fastest on the board.
        const timing = workerCycleTiming(anchors, {
          trudgeSpeed: WORKER_TRUDGE_SPEED_MIN
            + rh(i + 4003) * WORKER_TRUDGE_SPEED_SPAN * (hasSled ? 0.3 : hasBundle ? 0.55 : 1),
          workDurPerStop: 8 + rh(i + 4007) * 8,   // 8-16 s leaning into the work
          hiddenDur: 55 + rh(i + 6007) * 65,      // 55-120 s off-stage
          excludeR: figSnapR, offX, offY,
        });
        cycleDur = timing.cycleDur;
        phase = rh(i + 5003);                     // cycle offset 0..1
        hiddenFrac = timing.hiddenFrac;
        walkShare = timing.walkShare;
        legShares = timing.legShares;
      }
      return {
        anchors,
        cycleDur,
        phase,
        hiddenFrac,
        walkShare,
        legShares,
        // Phase 58-w3.8w: walk legs route around this central exclusion
        // radius (unit-disc; 0 = off). Read by workerWalkPoint. w3.9b:
        // this is the per-figure snap radius (= the true zone radius when
        // the ring is visible; a seeded band above it when hidden, so the
        // sharp ring dissolves while the centre stays avoided).
        excludeR: figSnapR,
        // Phase 58-w3.9b: shifted exclusion-zone centre (unit-disc).
        exclusionOffX: offX,
        exclusionOffY: offY,
        inGroup,
        // Heavy-step cadence (w3.8b): ~1.2-1.6 steps/s at speed 1
        // (rad/s here; Hz = stepFreq / 2π). Was 0.8-1.2 — combined
        // with the old 5 s legs it read as scurrying.
        stepFreq: 7.5 + rh(i + 8009) * 2.6,
        // Exhausted tool rhythm: one slow strike every ~1.5-2.5 s
        // (was 1.0-1.8 Hz — frantic).
        workFreq: 0.40 + rh(i + 9001) * 0.30,
        sizeJitter: 0.85 + rh(i + 10007) * 0.3,
        // ---- appearance variants (w3.8c) — fixed for life ----------
        // Coat: muted dark palette pick (see WORKER_COAT_PALETTE).
        coatIdx,
        coatRGB: WORKER_COAT_PALETTE[coatIdx],
        // Build: along-axis length ±20%, shoulder width ±25% —
        // broad stocky figures next to slim ones.
        buildLen: 0.80 + rh(i + 18011) * 0.40,
        buildWidth: 0.75 + rh(i + 18021) * 0.50,
        // Head: hood (larger coat-coloured blob merged into the
        // shoulders) vs cap (smaller darker dot, sits further
        // forward); some figures additionally stoop — head pulled
        // back toward the torso, hunched against the cold.
        hood: rh(i + 18031) < 0.45,
        stoop: rh(i + 18041) < 0.35 ? 0.5 + rh(i + 18051) * 0.5 : 0,
        hasLantern,
        hasSled,
        hasBundle,
        lanternSide: rh(i + 12007) < 0.5 ? -1 : 1,
        lanternSwingPhase: rh(i + 18081) * Math.PI * 2,
        flickerPhase: rh(i + 18091) * Math.PI * 2,
        glowScale: 2.2 + rh(i + 18101) * 0.6,     // halo radius, × figure length
        // Humanized gait seeds (w3.7z, calmed in w3.8b, calmed AGAIN
        // in w3.8d — operator: "Das Hin&her-Schwenken ist auch etwas
        // zu stark"): the walk is now nearly straight with only a
        // hint of drift (max lateral ≈ 1-3 % of leg length, was up to
        // ~11 %), and the pace warp is shallower/slower so it can no
        // longer spike the instantaneous speed above the band cap.
        meanderScale: 0.012 + rh(i + 17001) * 0.018, // lateral drift, × leg length
        meanderFreq: 0.5 + rh(i + 17011) * 0.6,      // drift waves per leg
        meanderPhase: rh(i + 17021) * Math.PI * 2,
        paceAmp: 0.035 + rh(i + 17031) * 0.035,      // deep-snow slow-down depth
        paceFreq: 0.8 + rh(i + 17041) * 0.6,         // pace cycles per leg
        pacePhase: rh(i + 17051) * Math.PI * 2,
        // More figures hesitate, and the stall is wider/longer — it
        // should read as catching breath in deep snow, not twitching.
        hesitate: rh(i + 17061) < 0.6 ? 0.5 + rh(i + 17071) * 0.5 : 0,
        hesitateAt: 0.30 + rh(i + 17081) * 0.40,     // where mid-path stall sits
        gaitSeed: rh(i + 17091) * Math.PI * 2,       // bob/wobble phase offset
      };
    });

    const scene = {
      figures,
      // Per-room population variance: ×0.75..1.3 on top of the
      // configured count (w3.8i) — rooms keep individual densities.
      countScale: 0.75 + rh(14009) * 0.55,
      lanternBias, // exposed for diag — per-room lantern density
      hasGroup,    // exposed for diag — group-frequency option evidence
      groupSize,
      // Phase 58-w3.9c: the TRUE exclusion zone (unit-disc) — the drawn
      // ring renders at this exact radius/centre at draw time (0 = off).
      excludeR,
      exclusionOffX: offX,
      exclusionOffY: offY,
    };
    if (WORKER_SCENE_CACHE.size >= WORKER_SCENE_CACHE_MAX) WORKER_SCENE_CACHE.clear();
    WORKER_SCENE_CACHE.set(cacheKey, scene);
    return scene;
  }

  // Warped walk progress along a leg (w3.7z "walking, not driving"):
  // smoothstep easing into/out of the stops, a subtle seeded
  // accelerate/decelerate stride cycle (pinned to 0 at both
  // endpoints), and for some figures a brief gaussian mid-path
  // hesitation — the figure stalls, shifts weight, then carries on.
  function workerWalkProgress(fig, p) {
    // w3.8d: smoothstep blended 55% toward linear — the pure
    // smoothstep's 1.5× mid-leg peak made even band-bottom figures
    // overshoot the pace cap; the blend keeps a soft ease into/out of
    // the stops at a 1.275× peak.
    const ss = p * p * (3 - 2 * p);
    let e = p + (ss - p) * 0.55;
    e += Math.sin(p * Math.PI * 2 * fig.paceFreq + fig.pacePhase) * fig.paceAmp * p * (1 - p);
    if (fig.hesitate > 0) {
      // w3.8b widened the gaussian 0.09 → 0.15; w3.8d widens again to
      // 0.20 and halves the depth — the catch-up slope after a stall
      // was the single biggest speed spike (≈ +0.35× on the leg pace).
      const d = (p - fig.hesitateAt) / 0.20;
      e -= fig.hesitate * 0.03 * Math.exp(-d * d) * Math.sin(Math.PI * p);
    }
    return Math.max(0, Math.min(1, e));
  }

  // Radial push: any point inside the (possibly offset) exclusion circle
  // is projected out to its boundary. Shared by the walk path, the
  // arc-length budget and the within-leg reparametrization so all three
  // agree on the same geometry.
  function workerSnapOutside(px, py, eR, ox, oy) {
    if (!(eR > 0)) return [px, py];
    const dx = px - ox;
    const dy = py - oy;
    const d = Math.hypot(dx, dy);
    if (d > 1e-4 && d < eR) {
      const s = eR / d;
      return [ox + dx * s, oy + dy * s];
    }
    return [px, py];
  }

  // Phase 58-w3.9b: the geometric chord parameter g∈[0,1] whose
  // re-routed (snapped) arc-length fraction equals `e`. When a leg's
  // chord is re-routed around the exclusion circle, equal steps in the
  // chord parameter are NOT equal steps in distance — near the circle's
  // tangent the snapped point swings far per unit chord, which raced the
  // figure ("sausen") even after the per-leg time budget was fixed.
  // Inverting arc-length here makes the figure cover equal DISTANCE per
  // unit time along the ring, so the wading speed is constant on the
  // ring exactly as on a straight leg. excludeR=0 returns e unchanged.
  function workerArcParam(a, b, e, eR, ox, oy) {
    if (!(eR > 0) || e <= 0) return Math.max(0, e);
    if (e >= 1) return 1;
    const N = 48;
    let prev = workerSnapOutside(a[0], a[1], eR, ox, oy);
    let total = 0;
    const segLen = new Array(N);
    for (let k = 1; k <= N; k += 1) {
      const u = k / N;
      const cur = workerSnapOutside(a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, eR, ox, oy);
      const l = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
      segLen[k - 1] = l;
      total += l;
      prev = cur;
    }
    if (total < 1e-9) return e;
    const target = e * total;
    let acc = 0;
    for (let k = 0; k < N; k += 1) {
      if (acc + segLen[k] >= target) {
        const frac = segLen[k] > 1e-9 ? (target - acc) / segLen[k] : 0;
        return (k + frac) / N;
      }
      acc += segLen[k];
    }
    return 1;
  }

  // Walk-leg position with meander: two incommensurate sinusoids give
  // a noise-like lateral drift around the straight line; the sin(πp)
  // envelope pins the path to the anchors at both ends. Returns
  // unit-disc coords.
  // Phase 58-w3.9l: `swayMul` (default 1 = original amplitude) scales the
  // lateral meander — one component of the configurable "Gehbewegung"
  // (walk-sway) knob. Same multiplier feeds the body bob + heading wobble
  // in the draw branch so a single slider calms (or amplifies) the whole
  // gait swing. swayMul=0 → straight leg (meander vanishes); the live
  // default is 0.55 (see the draw block), so existing definitions render
  // calmer per the operator's "schwingt zu viel" report.
  function workerWalkPoint(fig, a, b, p, swayMul = 1) {
    const e = workerWalkProgress(fig, p);
    const eR = fig.excludeR ?? 0;
    const ox = fig.exclusionOffX ?? 0;
    const oy = fig.exclusionOffY ?? 0;
    // w3.9b: map the eased time-fraction `e` onto an EQUAL-DISTANCE
    // position along the (re-routed) leg. eR=0 → g === e (byte-identical
    // straight-leg behaviour); eR>0 removes the tangent speed spike.
    const g = workerArcParam(a, b, e, eR, ox, oy);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1e-4;
    const nx = -dy / len;
    const ny = dx / len;
    const lat = (Math.sin(p * Math.PI * 2 * fig.meanderFreq + fig.meanderPhase) * 0.7
      + Math.sin(p * Math.PI * 2 * fig.meanderFreq * 2.33 + fig.meanderPhase * 1.7 + 1.1) * 0.3)
      * Math.sin(p * Math.PI) * fig.meanderScale * len * swayMul;
    let px = a[0] + dx * g + nx * lat;
    let py = a[1] + dy * g + ny * lat;
    // Phase 58-w3.8w "Mitte aussparen": a straight leg between two anchors
    // that already sit outside the zone can still cut a chord THROUGH it
    // (or the meander can nudge a sample inside). Push any in-zone sample
    // radially out to the (possibly offset) boundary so the path hugs the
    // exclusion circle — pure + deterministic, so the trail samples
    // (which call this same function) respect the zone too.
    [px, py] = workerSnapOutside(px, py, eR, ox, oy);
    return [px, py];
  }

  // ---- trampled-snow trails (Phase 58-w3.8a) -----------------------
  // Workers leave fading paths in the snow ("im Schnee gestampft").
  // NO accumulation canvas: because px/py from workerPoseAt are a PURE
  // function of normalized cycle time t (safeAge only feeds the
  // workPulse lean), every client can re-evaluate where a figure WAS
  // at any past moment. Each frame we walk the trailing
  // WORKER_TRAIL_FADE_SEC window, map it onto the figure's repeating
  // cycle, and stroke soft segments between consecutive path samples
  // with alpha falling off (smoothstep) by time-since-traversal.
  // Dashboard, /output and SSR therefore render pixel-identical
  // trails for a given age, and trails survive reloads for free.
  //
  // The sampled path is IDENTICAL every cycle (anchors + meander are
  // fixed per figure), so the samples are memoized ONCE per figure on
  // the scene object — bounded by WORKER_SCENE_CACHE. Per frame only
  // cheap segment strokes remain (~60 per visible figure), batched
  // into a handful of stroke() calls via alpha-band quantization.
  const WORKER_TRAIL_FADE_SEC = 75;    // trail lifetime before fully faded
  // w3.8b: 0.6 → 1.0 s — at the trudging pace (~0.04-0.054 units/s) a
  // 1 s sample still spans only ~3 px on a 133 px tile, and the longer
  // active stretch (~110-190 s) stays inside WORKER_TRAIL_MAX_SAMPLES.
  const WORKER_TRAIL_SAMPLE_SEC = 1.0; // path-time spacing between samples
  const WORKER_TRAIL_MAX_SAMPLES = 200;
  const WORKER_TRAIL_BANDS = 7;        // alpha quantization → batched strokes
  const WORKER_TRAIL_ALPHA = 0.085;    // peak alpha of a fresh segment
  // w3.9b: with "Spuren-Intensität" raised to 300% a fresh brightest-band
  // stroke peaks ≈ 0.24; this ceiling caps any pathological stack/lit
  // spike so the trail stays trampled-snow, never a white band.
  const WORKER_TRAIL_ALPHA_CEIL = 0.30;
  // Trampled wet snow: cool dark grey-blue ("22, 30, 44" historical),
  // lifted with the rest of the dark style (w3.8j) so established
  // paths survive stream encoding too.
  const WORKER_TRAIL_RGB = liftDarkRGB("22, 30, 44");
  // Remaining dark-style draw-time inks (historical values in the
  // liftDarkRGB calls — w3.8j lift applies uniformly). The pure-black
  // drop shadow stays pure black: it is invisible on the black
  // /output background by definition and only shades the dashboard.
  const WORKER_DARK_INK = {
    coatFallback: liftDarkRGB("15, 19, 27"),
    sledRope: liftDarkRGB("8, 10, 14"),
    sledBox: liftDarkRGB("13, 15, 20"),
    hoodOpening: liftDarkRGB("7, 9, 14"),
    cap: liftDarkRGB("9, 12, 18"),
    bundle: liftDarkRGB("31, 25, 18"),
  };

  // ---- non-compounding trail buffer (Phase 58-w3.9e) ---------------
  // Operator: "Die Schneespuren sollten sich nicht potenzieren wenn
  // mehrere Worker auf denselben Pfaden wandeln." Trails used to be
  // stroked straight onto the main canvas with per-segment alpha, so
  // where multiple figures (or a single figure's repeated cycles)
  // walked the SAME pixels the source-over alpha STACKED — a shared
  // corridor blew out N× brighter/darker than a single pass.
  //
  // Fix: render every trail stroke for this frame onto a dedicated
  // offscreen buffer with a NON-ADDITIVE merge that takes the MAX, not
  // the sum. Standard Porter-Duff 'over' (source- or destination-) all
  // accumulate alpha at low alpha, so we cannot carry the alpha in the
  // alpha channel and still get max. Instead each stroke is drawn
  // OPAQUE GREYSCALE with its per-segment trail alpha encoded in
  // luminance, composited with 'lighten' → each pixel ends up holding
  // the MAX (= freshest) pass's alpha, never the sum. A single CPU
  // pass then converts luminance→alpha and re-tints to style.trailRGB,
  // and the layer is blitted ONCE onto the main canvas with the
  // inherited composite (preserving the w3.43 between-animation
  // 'lighter' lift AND each style's source-over blend + room clip).
  // Result: 1 worker and 10 workers on one corridor read the SAME worn
  // path; distinct paths still render distinct; the 75 s fade survives
  // (per-stroke alpha unchanged); the intensity slider still scales the
  // single-pass prominence (and the alpha ceiling still caps it).
  //
  // willReadFrequently → CPU raster: deterministic across GPUs
  // (dashboard == SSR, no GPU readback variance) and no per-frame
  // GPU→CPU stall. Buffer is grow-only and reused across frames/rooms
  // (NO per-frame allocation); only the room bbox is cleared/read each
  // use. Cost: CPU stroke of the (already cheap) segments + one
  // getImageData/putImageData over the room bbox per worker room/frame.
  function createOffscreenCanvas(width, height) {
    if (typeof OffscreenCanvas !== "undefined") {
      return new OffscreenCanvas(width, height);
    }
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const cv = document.createElement("canvas");
      cv.width = width;
      cv.height = height;
      return cv;
    }
    return null;
  }
  let _workerTrailBuf = null;
  let _workerTrailCtx = null;
  function getWorkerTrailBuffer(minW, minH) {
    const needW = Math.max(1, Math.ceil(minW));
    const needH = Math.max(1, Math.ceil(minH));
    if (!_workerTrailBuf) {
      _workerTrailBuf = createOffscreenCanvas(needW, needH);
      if (!_workerTrailBuf) return null;
      _workerTrailCtx = _workerTrailBuf.getContext("2d", { willReadFrequently: true });
      if (!_workerTrailCtx) { _workerTrailBuf = null; return null; }
    } else if (_workerTrailBuf.width < needW || _workerTrailBuf.height < needH) {
      // Grow only — resizing also clears (we clear the used rect anyway).
      _workerTrailBuf.width = Math.max(_workerTrailBuf.width, needW);
      _workerTrailBuf.height = Math.max(_workerTrailBuf.height, needH);
    }
    return _workerTrailCtx;
  }

  // ---- render styles (Phase 58-w3.8e) ------------------------------
  // "city-workers" vs "city-workers-lit" share the ENTIRE behaviour
  // engine (seeding, anchors, groups, gait, trails geometry, variance
  // traits) — ONLY the painting differs, parametrized by one of these
  // style objects. Rationale: the physical projector maps pure black
  // to zero light and dark tones to faint light, so the near-black
  // silhouettes of the normal variant vanish on the board. The lit
  // style paints the SAME figures in mid-dark desaturated tones with
  // internal contrast (cold top-light, underside shading, lighter
  // head) so they read as humans on the beamer; trails invert from
  // darker-than-snow strokes to faintly LIT trampled paths (clearly
  // dimmer than the additive Snow flakes). The dark style carries the
  // exact historical constants — the normal variant must keep
  // rendering pixel-identical (operator A/B comparison contract).
  const WORKER_STYLE_DARK = {
    lit: false,
    trailRGB: WORKER_TRAIL_RGB,
    trailAlpha: WORKER_TRAIL_ALPHA,
  };
  const WORKER_STYLE_LIT = {
    lit: true,
    // Faint cool grey-white trampled paths: visible on black, well
    // below the Snow inside-animation's flake brightness (flakes run
    // small + high-alpha; this is wide + very low alpha).
    trailRGB: "168, 182, 200",
    trailAlpha: 0.045,
    coats: WORKER_LIT_COATS,
    sledRopeRGB: "70, 76, 88",
    sledBoxRGB: "84, 90, 102",
    bundleRGB: "116, 102, 84",
  };

  // ---- smooth presence envelope (Phase 58-w3.8h) -------------------
  // Operator (top immersion-killer): "Die laufenden Worker
  // verschwinden manchmal plötzlich und tauchen wieder auf". An
  // alpha-trace harness over 3+ full cycles × 4 rooms proved the pure
  // cycle math is jump-free (0 frame-to-frame alpha deltas > 0.1 in
  // ~78k frames); every observed pop came from DISCONTINUOUS INPUTS:
  //   (a) figureCount quantization — nonCriticalDensityScale flips
  //       1↔0.74↔0.54 with the per-frame pressureLevel, and
  //       round(4.5·intensity·countScale·scale) steps by ±1: the
  //       highest-index figure pops in/out at FULL alpha (the
  //       "derselbe Worker" symptom — it is always the same index),
  //   (b) age resets (snapshot/live-sync restarts) teleporting every
  //       figure to a different cycle position.
  // Root fix for (a): figureCount no longer reads the adaptive
  // density scale (see the draw branch) — ≤12 tiny ellipse fills are
  // negligible next to the trail strokes, and a deterministic count
  // also restores cross-client pixel identity under load.
  // Belt-and-suspenders for everything else: this envelope clamps the
  // RENDERED alpha slew of every figure as a final stage — a full
  // fade can never take less than WORKER_PRESENCE_FADE_SEC of WALL
  // time, whatever the cycle math, the count target or the age input
  // do. While a figure's target alpha is 0 but its envelope is still
  // draining, the figure is drawn as a fading ghost at its LAST KNOWN
  // pose (stored on the envelope), so even a hard discontinuity reads
  // as a calm fade-out in place.
  //
  // Determinism note: the envelope is client-local wall-clock
  // smoothing. Natural cycle fades move at ≤ ~0.31 alpha/s (FADE=0.08
  // of an active stretch ≥ ~30 s), well under the slew cap, so in
  // steady state rendered === target on every client and the
  // dashboard/SSR/output pixel-identity contract holds; clients only
  // diverge transiently in the exact windows that previously popped.
  const WORKER_PRESENCE_FADE_SEC = 1.75;            // full 0→1 fade, wall time
  const WORKER_PRESENCE_RATE = 1 / WORKER_PRESENCE_FADE_SEC;
  const WORKER_PRESENCE_ENVELOPES = new Map();      // `${roomKey}::${figIdx}` → env
  const WORKER_PRESENCE_ENVELOPES_MAX = 4096;

  // ---- sub-pixel anti-quantization micro-orbit (Phase 58-w3.8y) ----
  // Operator: SOME walking workers visibly stutter on /output while
  // others trudge smoothly, intermittently, per-figure. Root cause
  // (encoder-A/B + analytic trace, see .planning/debug/phase-58-worker-
  // perfigure-stutter.md): the figure draw path already renders at full
  // sub-pixel float precision — there is NO Math.round on any x/y — but
  // the trudge pace is only ~0.06-0.13 px/frame (≈1 pixel per 10-16
  // frames). A small, low-contrast figure translating that slowly cannot
  // be represented smoothly on the discrete pixel pipeline (8-bit raster
  // → VP9/WebRTC encode → projector grid): its centroid holds a pixel for
  // several frames then snaps a pixel — the per-figure plateau-then-jump
  // stutter. Faster/diagonal figures cross pixel boundaries every frame
  // (smooth); brighter/larger figures (lantern carriers) resolve a finer
  // centroid so their snaps are sub-perceptual (smooth) — that is the
  // brightness correlation. Encoder-A/B proved brightness/edge-feather/
  // luma-breathing do NOT help; only per-frame MOTION MAGNITUDE does.
  //
  // Fix: add a tiny CONSTANT-SPEED circular micro-orbit to each WALKING
  // figure's rendered position. A circle (cos/sin, fixed rate) has no
  // velocity zero-crossing, so the instantaneous per-frame motion stays
  // above the grid-quantization threshold (~0.2 px/frame) on EVERY frame.
  // The orbit AVERAGES TO ZERO over a cycle, so the slow net trudge, the
  // dark/sparse mood, the per-figure variance and — because it is a pure
  // function of (age, seed) — the dashboard==SSR==/output determinism
  // contract are all preserved. Pace-scaled so it eases in/out with the
  // stride (no pop at work→walk) and vanishes while a figure stands/works.
  const WORKER_ANTIQ_RADIUS = 0.16;  // orbit radius as a fraction of figLen
  const WORKER_ANTIQ_HZ = 1.8;       // orbit rate (Hz) — fixed, cadence-independent
  const WORKER_ANTIQ_OMEGA = WORKER_ANTIQ_HZ * Math.PI * 2;
  // Phase 58-w3.9l: the walk-sway knob also scales this anti-quantization
  // micro-orbit DOWN (it is a tiny circular motion the operator may read as
  // part of the swinging), but never below this pixel floor — so the
  // v1.2.48 per-frame motion stays above the /output pixel-grid threshold
  // and slow trudgers don't stutter again. For figures whose base orbit is
  // already sub-pixel (small figLen) the floor caps at the base radius, so
  // the smallest figures — which need the fix most — keep their full orbit.
  const WORKER_ANTIQ_MIN_PX = 0.5;

  function getWorkerPresenceEnvelope(key, nowMs) {
    let env = WORKER_PRESENCE_ENVELOPES.get(key);
    if (!env) {
      if (WORKER_PRESENCE_ENVELOPES.size >= WORKER_PRESENCE_ENVELOPES_MAX) {
        // Bounded safety valve — never hit in practice (rooms × 12).
        WORKER_PRESENCE_ENVELOPES.clear();
      }
      // New envelopes start at 0: a freshly seen figure ALWAYS fades
      // in (covers client load mid-cycle too — strictly smoother).
      env = { alpha: 0, px: 0, py: 0, heading: 0, atMs: nowMs };
      WORKER_PRESENCE_ENVELOPES.set(key, env);
    }
    return env;
  }

  function getWorkerTrailSamples(fig, figIndex, swayMul = 1) {
    // Phase 58-w3.9l: the trampled path follows the (sway-scaled) meander,
    // so the memo is keyed on the sway multiplier (rounded → no float
    // thrash). A live "Gehbewegung" drag re-samples; once committed the
    // value is stable and the cached samples are reused.
    const swayKey = Math.round(swayMul * 100);
    if (fig.trailSamples && fig.trailSamplesSway === swayKey) return fig.trailSamples;
    const activeDur = (1 - fig.hiddenFrac) * fig.cycleDur;
    const count = Math.max(12, Math.min(
      WORKER_TRAIL_MAX_SAMPLES,
      Math.round(activeDur / WORKER_TRAIL_SAMPLE_SEC),
    ));
    const samples = new Array(count + 1);
    for (let j = 0; j <= count; j += 1) {
      const t = fig.hiddenFrac + (j / count) * (1 - fig.hiddenFrac);
      // safeAge=0 is fine: position + fade are pure in t (the safeAge
      // param only shapes workPulse, which trails don't read).
      const pose = workerPoseAt(fig, t, 0, figIndex, swayMul);
      samples[j] = pose
        ? { t, px: pose.px, py: pose.py, fade: pose.fade }
        : { t, px: 0, py: 0, fade: 0 };
    }
    fig.trailSamples = samples;
    fig.trailSamplesSway = swayKey;
    return samples;
  }

  // Resolve a figure's pose for normalized cycle time t (0..1).
  // Returns null while the figure is off-stage; otherwise
  // { px, py, heading, fade, walking, workPulse } in unit-disc
  // coordinates (caller scales by room half-extents).
  function workerPoseAt(fig, t, safeAge, figIndex, swayMul = 1) {
    if (t < fig.hiddenFrac) return null;
    const u = (t - fig.hiddenFrac) / (1 - fig.hiddenFrac); // active progress 0..1
    // Smooth fade in/out at the cycle boundaries (no popping).
    const FADE = 0.08;
    const fade = u < FADE ? u / FADE : u > 1 - FADE ? (1 - u) / FADE : 1;
    const anchors = fig.anchors;
    const legs = anchors.length - 1;
    // Segment layout across active time: work0,walk0,work1,walk1,…workN.
    // w3.8b: the walk-time budget is split by LEG LENGTH (legShares),
    // not equally — uniform trudge speed across short and long legs.
    const workSeg = (1 - fig.walkShare) / anchors.length;
    let rem = u;
    for (let k = 0; k < anchors.length; k += 1) {
      // WORK at anchor k
      if (rem < workSeg) {
        const a = anchors[k];
        const toward = anchors[Math.min(k + 1, anchors.length - 1)];
        const from = anchors[Math.max(k - 1, 0)];
        const dirX = k < anchors.length - 1 ? toward[0] - a[0] : a[0] - from[0];
        const dirY = k < anchors.length - 1 ? toward[1] - a[1] : a[1] - from[1];
        const heading = Math.atan2(dirY, dirX);
        // Rhythmic tool motion: biased half-sine so it reads as a
        // repeated "strike/shovel" lean rather than a symmetric wiggle.
        const strike = Math.sin(safeAge * Math.PI * 2 * fig.workFreq + figIndex * 1.7);
        const workPulse = Math.max(0, strike) * Math.max(0, strike);
        return { px: a[0], py: a[1], heading, fade, walking: false, workPulse };
      }
      rem -= workSeg;
      if (k >= legs) break;
      // WALK leg k -> k+1 — curved, pace-varied path (w3.7z). Heading
      // follows the meander tangent (sampled numerically) so the body
      // gently corrects course along the curve instead of pointing
      // rigidly at the destination; `pace` (normalized stride speed,
      // ~1 = average leg speed) feeds the step-bob amplitude in the
      // draw branch so the figure settles when easing into a stop.
      const walkSeg = fig.walkShare * (fig.legShares?.[k] ?? 1 / legs);
      if (rem < walkSeg) {
        const p = rem / walkSeg;
        const a = anchors[k];
        const b = anchors[k + 1];
        const pt = workerWalkPoint(fig, a, b, p, swayMul);
        const EPS = 0.015;
        const ahead = workerWalkPoint(fig, a, b, Math.min(1, p + EPS), swayMul);
        const ddx = ahead[0] - pt[0];
        const ddy = ahead[1] - pt[1];
        const stepLen = Math.hypot(ddx, ddy);
        const legLen = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-4;
        // During a hesitation stall the tangent degenerates — fall
        // back to the leg direction instead of atan2(0,0) snapping.
        const heading = stepLen > legLen * EPS * 0.2
          ? Math.atan2(ddy, ddx)
          : Math.atan2(b[1] - a[1], b[0] - a[0]);
        const pace = Math.min(1.8, stepLen / (legLen * EPS));
        return { px: pt[0], py: pt[1], heading, fade, walking: true, workPulse: 0, pace };
      }
      rem -= walkSeg;
    }
    // Numeric edge (u === 1): hold the last anchor.
    const last = anchors[anchors.length - 1];
    return { px: last[0], py: last[1], heading: 0, fade, walking: false, workPulse: 0 };
  }

  // Deterministic per-room / per-instance phase offset & noise salt so multiple
  // corridors/rooms starting at the exact same millisecond (e.g. when camera
  // animations are switched on) flicker completely independently while staying
  // 100% synchronized between Dashboard, /output and solid-color gate coupling.
  function resolveFlickerSeedOffset(seed) {
    if (seed === undefined || seed === null || seed === "" || seed === 0) {
      return { timeOffset: 0, speedMul: 1, noiseSalt: 0 };
    }
    const text = String(seed);
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const u1 = ((h >>> 0) % 10007) / 10007;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    const u2 = ((h >>> 0) % 10007) / 10007;
    h = Math.imul(h ^ (h >>> 16), 2246822519);
    const u3 = ((h >>> 0) % 10007) / 10007;
    return {
      timeOffset: u1 * 97.3,
      speedMul: 0.84 + u2 * 0.36, // 0.84x .. 1.20x so corridors never drift back into lockstep
      noiseSalt: u3 * 173.7,
    };
  }

  // Shared gate function for the hull-flicker coded effect.
  // Deterministic in (age, speed, intensity, seed); matches the exact timeline
  // math that used to live inline in the hull-flicker draw branch.
  // Consumers read `isOnPeriod` to know whether the lamp is currently lit.
  function computeHullFlickerGate(age, speed = 1, intensity = 1, seed = "") {
    const rawAge = Number.isFinite(age) ? age * (Number.isFinite(speed) && speed > 0 ? speed : 1) : 0;
    const { timeOffset, speedMul, noiseSalt } = resolveFlickerSeedOffset(seed);
    const effectiveAge = rawAge * speedMul + timeOffset;
    const safeIntensity = Number.isFinite(intensity) ? intensity : 1;
    const timeline = effectiveAge * (1.6 + safeIntensity * 0.5);
    const step = Math.floor(timeline * 6);
    const gate = ctx.flickerNoise(step * 0.08 + 3.9 + noiseSalt);
    const isOnPeriod = gate > 0.72;
    let flickerIntensity = 0;
    if (isOnPeriod) {
      const baseFlicker = (ctx.flickerNoise(step * 0.22 + 7.4 + noiseSalt * 1.37) * 0.55 +
        ctx.flickerNoise(step * 0.55 + 15.2 + noiseSalt * 2.11) * 0.35 +
        ctx.flickerNoise(step * 1.1 + 28.6 + noiseSalt * 3.07) * 0.1);
      flickerIntensity = (0.4 + baseFlicker * 0.6) * safeIntensity;
    }
    return { isOnPeriod, flickerIntensity, step, gate };
  }

  function isHullFlickerLampOff(age, speed = 1, intensity = 1, seed = "") {
    return !computeHullFlickerGate(age, speed, intensity, seed).isOnPeriod;
  }

  // Shared gate for the power-outage coded effect. Mirrors the
  // flashNoise threshold used inside the power-outage draw branch
  // (Math.abs(sin*sin) > 0.78 == "brief blue flash"). For
  // breaksSolidColor coupling we treat those flash moments as the
  // ON period — solid-color renders briefly when the flash fires
  // and is gated dark the rest of the time, so a solid-color room
  // visibly behaves like the power is mostly out with intermittent
  // recoveries.
  function computePowerOutageGate(age, speed = 1, intensity = 1, seed = "") {
    const rawAge = Number.isFinite(age) ? age * (Number.isFinite(speed) && speed > 0 ? speed : 1) : 0;
    const { timeOffset, speedMul, noiseSalt } = resolveFlickerSeedOffset(seed);
    const effectiveAge = rawAge * speedMul + timeOffset;
    const flashNoise = Math.abs(Math.sin(effectiveAge * 53.7 + noiseSalt) * Math.sin(effectiveAge * 71.3 + noiseSalt * 1.7));
    const isOnPeriod = flashNoise > 0.78;
    return { isOnPeriod, flashNoise };
  }

  function isPowerOutageLampOff(age, speed = 1, intensity = 1, seed = "") {
    return !computePowerOutageGate(age, speed, intensity, seed).isOnPeriod;
  }

  function drawSiren(c, age, x, y, radius, brightness) {
    const glow = c.createRadialGradient(x, y, 0, x, y, radius);
    glow.addColorStop(0, "rgba(255,214,178,.93)");
    glow.addColorStop(0.08, "rgba(255,48,31,.85)");
    glow.addColorStop(0.44, "rgba(255,18,14,.49)");
    glow.addColorStop(1, "rgba(171,0,0,0)");
    const baseAlpha = c.globalAlpha * brightness;
    c.fillStyle = glow;
    for (const offset of [0, Math.PI]) {
      const bearing = age * 4.3 + offset;
      for (let layer = 0; layer < 5; layer++) {
        const spread = .36 - layer * .05;
        c.globalAlpha = baseAlpha * (.13 + layer * .025);
        c.beginPath();
        c.moveTo(x, y);
        c.arc(x, y, radius, bearing - spread, bearing + spread);
        c.closePath();
        c.fill();
      }
    }
    const lamp = c.createRadialGradient(x, y, 0, x, y, radius * .08);
    lamp.addColorStop(0, "#ffe4cf");
    lamp.addColorStop(.24, "rgba(255,29,25,.75)");
    lamp.addColorStop(1, "rgba(210,14,9,0)");
    c.globalAlpha = baseAlpha;
    c.fillStyle = lamp;
    c.beginPath();
    c.arc(x, y, radius * .08, 0, 2 * Math.PI);
    c.fill();
  }

  const saturate = value => Math.max(0, Math.min(1, value));
  const intruderPulse = age => .1 + ((Math.sin(age * 9) + 1) / 2) * .24;

  function drawLightPool(c, x, y, radiusX, radiusY, color, brightness) {
    if (brightness <= .003) return;
    c.save();
    c.translate(x, y);
    c.scale(radiusX, radiusY);
    const glow = c.createRadialGradient(0, 0, 0, 0, 0, 1);
    glow.addColorStop(0, `${color}ff`);
    glow.addColorStop(.21, `${color}b0`);
    glow.addColorStop(.56, `${color}3b`);
    glow.addColorStop(1, `${color}00`);
    c.fillStyle = glow;
    c.globalAlpha *= brightness;
    c.fillRect(-1, -1, 2, 2);
    c.restore();
  }

  function drawMechanicalDocking(c, age, x, y, width, height, color, brightness) {
    const locked = smoothRange(age, 1.24, 1.55);
    const travel = smoothRange(age, .17, 1.3);
    const settle = Math.exp(-Math.max(0, age - 1.38) * 4) * smoothRange(age, 1.32, 1.4);
    const railOffset = width * (.38 - .16 * travel);
    for (const sign of [-1, 1]) {
      const railX = x + sign * railOffset;
      drawLightPool(c, railX, y, width * .23, height * .64, color, brightness * (.47 * (1 - locked) + .25 * settle));
      const lamp = .21 + .79 * smoothRange(age, .12, .48);
      for (const end of [-1, 1]) {
        drawLightPool(c, railX, y + end * height * .22, width * .083, height * .17, color,
          brightness * lamp * (.7 * (1 - locked) + .17 * locked));
      }
    }
    const idle = .31 + .025 * Math.sin(age * 2.3);
    drawLightPool(c, x, y, width * .68, height * .67, color, brightness * (idle * locked + .4 * settle));
  }

  const defaultConsoleLights = [{ x: .5, y: .5, radiusX: .43, radiusY: .43, pattern: "pulse", level: .9 }];

  function drawConsoleLighting(c, age, left, top, width, height, color, brightness, lights = defaultConsoleLights) {
    c.save();
    c.globalCompositeOperation = "lighter";
    c.translate(left, top);
    c.scale(width, height);
    const chase = (age % 1.65) / 1.65;
    lights.forEach((light, index) => {
      const time = age + index * .91;
      const { radiusX, radiusY, level, pattern } = light;
      const tint = light.color || color;
      const inward = pattern === "chase-inward";
      const sweeps = inward || pattern === "chase";
      let pulse;
      switch (pattern) {
        case "screen": pulse = .64 + .19 * Math.sin(time * 10.1) ** 4 + .16 * Math.sin(time * 3.9) ** 6; break;
        case "steady": pulse = 1; break;
        case "chase":
        case "chase-inward": pulse = .39; break;
        case "flash": pulse = .43 + .57 * (.5 + .5 * Math.cos(time * 3.5)) ** 6; break;
        default: pulse = .73 + .24 * Math.cos(time * 2.4);
      }
      c.save();
      c.translate(light.x, light.y);
      const angle = (light.angle ?? 0) * Math.PI / 180;
      c.rotate(angle);
      drawLightPool(c, 0, 0, radiusX, radiusY, tint, brightness * level * pulse);
      if (sweeps) {
        const envelope = smoothRange(chase, 0, .13) * (1 - smoothRange(chase, .83, 1));
        const towardCenter = (.5 - light.x) * Math.cos(angle) + (.5 - light.y) * Math.sin(angle);
        const direction = inward && towardCenter < 0 ? -1 : 1;
        drawLightPool(c, direction * (chase * 1.56 - .78) * radiusX, 0, radiusX * .54, radiusY * .91, tint,
          brightness * level * envelope);
      }
      c.restore();
    });
    c.restore();
  }

  const beaconSprites = new Map();
  let warningBeaconAnchorsCache;

  function warningBeaconSprite(color, beamWidth, beamOnly) {
    const key = `${color}:${beamWidth}:${beamOnly}`;
    if (beaconSprites.has(key)) return beaconSprites.get(key);
    const radius = 128;
    const canvas = createOffscreenCanvas(radius * 2, radius * 2);
    const c = canvas.getContext("2d");
    c.translate(radius, radius);
    if (!beamOnly) drawLightPool(c, 0, 0, radius * .22, radius * .22, color, .58);
    const glow = c.createRadialGradient(0, 0, 0, 0, 0, radius);
    glow.addColorStop(0, `${color}${beamOnly ? "00" : "ff"}`);
    if (beamOnly) glow.addColorStop(.13, `${color}00`);
    glow.addColorStop(.21, `${color}dc`);
    glow.addColorStop(.57, `${color}86`);
    glow.addColorStop(1, `${color}00`);
    c.fillStyle = glow;
    const halfAngle = beamWidth * Math.PI / 360;
    for (const direction of [0, Math.PI]) {
      for (const fraction of [1, .84, .68, .51, .34]) {
        const spread = halfAngle * fraction;
        c.globalAlpha = .25;
        c.beginPath();
        c.moveTo(0, 0);
        c.arc(0, 0, radius, direction - spread, direction + spread);
        c.closePath();
        c.fill();
      }
    }
    c.globalAlpha = 1;
    if (!beamOnly) drawLightPool(c, 0, 0, radius * .073, radius * .073, "#fff0e3", .86);
    if (beaconSprites.size >= 8) beaconSprites.delete(beaconSprites.keys().next().value);
    beaconSprites.set(key, canvas);
    return canvas;
  }

  function drawWarningBeacons(c, age, x, y, width, height, color, brightness,
    { shipBoardId, effectSequence, beaconIntensityByRoom }) {
    const { width: canvasWidth, height: canvasHeight } = c.canvas;
    const rooms = shipBoardId && ctx.getBoard(shipBoardId)?.rooms;
    const roomIds = effectSequence?.beaconRoomIds ?? [];
    const anchored = rooms && roomIds.length > 0;
    let points;
    if (anchored) {
      const cacheKey = `${shipBoardId}:${canvasWidth}x${canvasHeight}:${roomIds.join(",")}`;
      if (!ctx.state?.alignMode && warningBeaconAnchorsCache?.key === cacheKey && warningBeaconAnchorsCache.rooms === rooms) {
        points = warningBeaconAnchorsCache.points;
      } else {
        points = rooms.filter(room => roomIds.includes(room.id)).map(room => {
          const center = ctx.getRoomLabelPosition(room, shipBoardId);
          return [center.x * canvasWidth, center.y * canvasHeight, room.id];
        });
        warningBeaconAnchorsCache = { key: cacheKey, rooms, points };
      }
    } else {
      points = [[x - width * .27, y - height * .26], [x + width * .27, y - height * .26],
        [x - width * .27, y + height * .26], [x + width * .27, y + height * .26]];
    }
    if (!points.length) return;
    const diameter = anchored ? Math.min(canvasWidth, canvasHeight) : Math.min(width, height);
    const radius = diameter * (effectSequence?.beaconRadius ?? .11);
    const beamWidth = effectSequence?.beaconBeamWidth ?? 41;
    points.forEach(([px, py, roomId], index) => {
      const start = index % 4 * .08;
      const attack = smoothRange(age, start, start + .27);
      const level = (effectSequence?.beaconIntensityByRoom?.[roomId] ?? 1) * (beaconIntensityByRoom?.[roomId] ?? 1);
      if (attack <= 0 || level <= 0) return;
      const beamOnly = effectSequence?.beaconBeamOnlyRoomIds?.includes(roomId) === true;
      const sprite = warningBeaconSprite(effectSequence?.beaconColorsByRoom?.[roomId] ?? color, beamWidth, beamOnly);
      c.save();
      c.translate(px, py);
      c.rotate(age * (index % 2 ? -3.72 : 3.72) + index * 1.77);
      c.globalAlpha *= brightness * attack * level;
      c.drawImage(sprite, -radius, -radius, radius * 2, radius * 2);
      c.restore();
    });
  }

  // Legacy board exports without sequence settings keep their original cue.
  const shipDetonations = [
    { time: .95, x: .85, y: .29, strength: .72 },
    { time: 2.45, x: .23, y: .72, strength: .84 },
    { time: 4.1, x: .78, y: .75, strength: .88 },
    { time: 5.85, x: .29, y: .23, strength: .93 },
    { time: 7.24, x: .52, y: .51, strength: 1.24 },
  ];

  function closestDetonationRoom(rooms, px, py) {
    let nearest;
    let distance = Infinity;
    for (const room of rooms) {
      const candidate = (room.centerX - px) ** 2 + (room.centerY - py) ** 2;
      if (candidate < distance) {
        nearest = room;
        distance = candidate;
      }
    }
    return nearest;
  }

  function planShipDetonations(cues, x, y, width, height, rooms, flashGroups) {
    const poolsByRoom = new Map();
    for (const { roomIds } of flashGroups ?? []) {
      const pool = rooms.filter(room => roomIds.includes(room.id) && !poolsByRoom.has(room.id));
      for (const room of pool) poolsByRoom.set(room.id, pool);
    }
    let available = rooms.slice();
    let wave;
    let wavePool;
    return cues.map(cue => {
      if (!available.length) available = rooms.slice();
      const px = x + (cue.x - .5) * width;
      const py = y + (cue.y - .5) * height;
      if (poolsByRoom.size && cue.wave !== wave) {
        wave = cue.wave;
        const firstRoom = closestDetonationRoom(available, px, py);
        wavePool = poolsByRoom.get(firstRoom?.id) ?? (firstRoom && [firstRoom]);
      }
      const candidates = wavePool ? available.filter(room => wavePool.includes(room)) : available;
      const room = closestDetonationRoom(candidates.length ? candidates : wavePool ?? rooms, px, py);
      if (room && available.includes(room)) available.splice(available.indexOf(room), 1);
      return { ...cue, px: room?.centerX ?? px, py: room?.centerY ?? py, room };
    });
  }

  const blastProfiles = {
    shockwave: { scale: 1.18, aspect: .82, flash: .55, fan: 1, sparks: 22,
      core: "#fff8de", glow: "#ffd095", flare: "rgba(255,115,40,.76)", debris: "#ffd7a3" },
    rupture: { scale: .90, aspect: .58, flash: .31, fan: .44, sparks: 29,
      core: "#fff1d2", glow: "#f9a958", flare: "rgba(221,62,20,.75)", debris: "#fcc079" },
    electrical: { scale: .48, aspect: .87, flash: .16, fan: .82, sparks: 20,
      core: "#f4fcff", glow: "#cbebff", flare: "rgba(87,161,255,.82)", debris: "#d8efff" },
    cascade: { scale: .94, aspect: .73, flash: .34, fan: .88, sparks: 25,
      core: "#fff3d3", glow: "#fba851", flare: "rgba(243,69,18,.84)", debris: "#ffc784" },
  };

  const blastSprites = new Map();

  function drawBlastBloom(c, x, y, radius, profile, opacity, hot = true) {
    const color = hot ? profile.core : profile.flare;
    if (!blastSprites.has(color)) {
      const sprite = document.createElement("canvas");
      sprite.width = sprite.height = 96;
      const g = sprite.getContext("2d");
      const bloom = g.createRadialGradient(48, 48, 0, 48, 48, 48);
      bloom.addColorStop(0, color);
      bloom.addColorStop(.24, hot ? profile.glow : color);
      bloom.addColorStop(.58, hot ? profile.flare : color.replace(/,[.\d]+\)$/, ",.24)"));
      bloom.addColorStop(1, "transparent");
      g.fillStyle = bloom;
      g.fillRect(0, 0, 96, 96);
      blastSprites.set(color, sprite);
    }
    c.globalAlpha = saturate(opacity);
    c.drawImage(blastSprites.get(color), x - radius, y - radius, radius * 2, radius * 2);
  }

  let emberBuf = new Float32Array(64 * 7);

  function drawEmberSpray(c, progress, radius, strength, count, seed, fan, color, size) {
    if (count <= 0) return;
    if (count * 7 > emberBuf.length) {
      emberBuf = new Float32Array(count * 7);
    }
    let active = 0;
    for (let i = 0; i < count; i++) {
      const grain = seed + i * 87.37;
      const age = (progress - .15 * heatHash01(grain)) / (.27 + .73 * heatHash01(grain + 21));
      if (age <= 0 || age >= 1) continue;
      const angle = (heatHash01(grain + 1) - .5) * fan * 2 * Math.PI;
      const speed = radius * (.26 + .85 * heatHash01(grain + 2));
      const travel = age * (2 - age);
      const earlier = Math.max(0, age - (.045 + .23 * heatHash01(grain + 4)) * (1 - age * .68));
      const tailTravel = earlier * (2 - earlier);
      const dx = Math.cos(angle) * speed;
      const dy = Math.sin(angle) * speed;
      const gravity = radius * (.12 + .16 * heatHash01(grain + 6));
      const x = dx * travel;
      const y = dy * travel + gravity * age ** 2;
      const tailX = dx * tailTravel;
      const tailY = dy * tailTravel + gravity * earlier ** 2;
      const length = Math.hypot(x - tailX, y - tailY) || 1;
      const width = size * (.52 + .65 * heatHash01(grain + 3)) * (1 - age * .84);
      const nx = (tailY - y) / length * width;
      const ny = (x - tailX) / length * width;
      const base = active * 7;
      emberBuf[base] = x;
      emberBuf[base + 1] = y;
      emberBuf[base + 2] = tailX;
      emberBuf[base + 3] = tailY;
      emberBuf[base + 4] = nx;
      emberBuf[base + 5] = ny;
      emberBuf[base + 6] = width * .56;
      active += 1;
    }
    if (active === 0) return;
    c.fillStyle = color;
    c.globalAlpha = saturate(strength * .31);
    c.beginPath();
    for (let i = 0; i < active; i++) {
      const base = i * 7;
      const x = emberBuf[base], y = emberBuf[base + 1];
      const tailX = emberBuf[base + 2], tailY = emberBuf[base + 3];
      const nx = emberBuf[base + 4], ny = emberBuf[base + 5];
      c.moveTo(tailX, tailY);
      c.quadraticCurveTo(x + nx * 2.8, y + ny * 2.8, x, y);
      c.quadraticCurveTo(x - nx * 2.8, y - ny * 2.8, tailX, tailY);
    }
    c.fill();
    c.globalAlpha = saturate(strength * .93);
    c.beginPath();
    for (let i = 0; i < active; i++) {
      const base = i * 7;
      const x = emberBuf[base], y = emberBuf[base + 1];
      const tailX = emberBuf[base + 2], tailY = emberBuf[base + 3];
      const nx = emberBuf[base + 4], ny = emberBuf[base + 5];
      c.moveTo(tailX, tailY);
      c.quadraticCurveTo(x + nx, y + ny, x, y);
      c.quadraticCurveTo(x - nx, y - ny, tailX, tailY);
    }
    c.fill();
    c.fillStyle = "#fff8eb";
    c.beginPath();
    for (let i = 0; i < active; i++) {
      const base = i * 7;
      const x = emberBuf[base], y = emberBuf[base + 1], core = emberBuf[base + 6];
      c.moveTo(x + core, y);
      c.arc(x, y, core, 0, 2 * Math.PI);
    }
    c.fill();
  }

  function drawDetonation(c, cue, elapsed, diameter, alpha, density, profile) {
    const duration = cue.duration ?? 1.1;
    const progress = elapsed / duration;
    const spread = Math.sqrt(progress);
    const radius = diameter * cue.strength * profile.scale * (cue.size ?? 1) * (.05 + .21 * spread);
    const strength = alpha * (cue.brightness ?? 1);
    const seed = cue.time * 173.7;
    c.save();
    c.translate(cue.px, cue.py);
    c.rotate(cue.rotation ?? 0);
    c.scale(1, profile.aspect);
    c.globalCompositeOperation = "lighter";
    drawBlastBloom(c, 0, 0, radius * .77, profile, strength * Math.exp(-progress * 8));
    // Turbulent lobes spread and cool at different rates, so the blast has a diffuse edge.
    for (let i = 0; i < 7; i++) {
      const lobe = seed + i * 31.7;
      const time = progress - heatHash01(lobe) * .07;
      if (time < 0) continue;
      const angle = (heatHash01(lobe + 1) - .5) * profile.fan * 2 * Math.PI;
      const travel = radius * Math.sqrt(time) * (.28 + 1.14 * heatHash01(lobe + 2));
      const size = radius * (.36 + .42 * heatHash01(lobe + 3)) * (.76 + .45 * time);
      const heat = Math.exp(-time * (2.9 + 2.8 * heatHash01(lobe + 4)));
      drawBlastBloom(c, Math.cos(angle) * travel, Math.sin(angle) * travel - radius * time * .24,
        size, profile, strength * heat * (.20 + .36 * heatHash01(lobe + 5)), i % 3 === 0);
    }
    if (cue.style === "cascade") {
      for (const [delay, direction] of [[.14, -1], [.28, 1]]) {
        const local = (elapsed - delay / (cue.soundRate ?? 1)) / duration;
        if (local < 0) continue;
        const spread = Math.sqrt(local);
        drawBlastBloom(c, direction * radius * .65, radius * (.15 - delay),
          radius * (.23 + .66 * spread), profile, strength * Math.exp(-local * 7) * .88);
      }
    }

    drawEmberSpray(c, progress, radius * 1.32, strength * (1 - progress),
      Math.round(profile.sparks * density), seed, profile.fan, profile.debris, Math.max(.75, diameter * .00185));
    c.restore();
  }

  function drawLocalSparks(c, bursts, age, brightness, density, intensity) {
    for (const { room, seed, time, duration } of bursts) {
      const progress = (age - time) / duration;
      if (!room || progress < 0 || progress >= 1) continue;
      const length = Math.min(Math.max(room.width, room.height) * .47, Math.min(room.width, room.height) * 1.22);
      const bearing = heatHash01(seed + 12);
      const narrow = Math.max(room.width, room.height) > Math.min(room.width, room.height) * 2.2;
      const heading = narrow
        ? (room.height > room.width ? Math.PI / 2 : 0) + (bearing > .5 ? Math.PI : 0) + (bearing - .5) * .8
        : bearing * 2 * Math.PI;
      c.save();
      const clipped = room.path2d ? (c.clip(room.path2d), true) : ctx.clipToPolygon(room.polygon);
      if (clipped) {
        c.translate(room.centerX - Math.cos(heading) * length * .35,
          room.centerY - Math.sin(heading) * length * .35);
        c.rotate(heading);
        c.globalCompositeOperation = "lighter";
        const strength = brightness * intensity * (1 - progress);
        drawBlastBloom(c, 0, 0, length * .22, blastProfiles.shockwave, strength * Math.exp(-progress * 16));
        drawEmberSpray(c, progress, length, strength, Math.round(14 * density),
          seed, .30, "#ffba69", Math.max(.65, length * .026));
        drawEmberSpray(c, progress, length * .77, strength, Math.round(6 * density),
          seed + 500, .22, "#ffdfad", Math.max(.55, length * .019));
      }
      c.restore();
    }
  }

  let powerLampSprite;

  function getPowerLampSprite() {
    if (!powerLampSprite) {
      powerLampSprite = document.createElement("canvas");
      powerLampSprite.width = powerLampSprite.height = 96;
      const lamp = powerLampSprite.getContext("2d");
      const glow = lamp.createRadialGradient(48, 48, 0, 48, 48, 48);
      glow.addColorStop(0, "rgba(255,235,185,.48)");
      glow.addColorStop(.45, "rgba(248,216,163,.22)");
      glow.addColorStop(1, "rgba(248,216,163,0)");
      lamp.fillStyle = glow;
      lamp.fillRect(0, 0, 96, 96);
    }
    return powerLampSprite;
  }

  function drawShipLights(c, brightness, rooms, boardId, levels) {
    const roomMetricsById = getShipRoomMetricsMap(boardId, rooms, c.canvas);
    for (const room of rooms) {
      const level = levels(room.id);
      if (level <= 0) continue;
      const bounds = roomMetricsById.get(room.id) ?? ctx.getRoomRenderMetrics(room, boardId);
      c.save();
      const clipped = bounds.path2d ? (c.clip(bounds.path2d), true) : ctx.clipToPolygon(bounds.polygon);
      if (clipped) {
        c.globalAlpha = 1;
        drawPowerLight(c, bounds.minX, bounds.minY, bounds.width, bounds.height, brightness * level);
      }
      c.restore();
    }
  }

  function drawPowerLight(c, x, y, width, height, brightness) {
    if (brightness <= 0 || width <= 0 || height <= 0) return;
    const margin = Math.min(width, height) * .26;
    c.save();
    c.globalCompositeOperation = "lighter";
    c.globalAlpha *= brightness * .82;
    c.drawImage(getPowerLampSprite(), x - margin, y - margin, width + 2 * margin, height + 2 * margin);
    c.restore();
  }

  function powerWarmup(age, seed, minMs, maxMs) {
    const from = Math.min(minMs, maxMs) / 1000;
    const to = Math.max(minMs, maxMs) / 1000;
    const ignite = from + (to - from) * heatHash01(seed + 12);
    if (age >= ignite + .15) return 1;
    let glow = .042 + .958 * smoothRange(age, ignite - .055, ignite + .15);
    const attempts = 2 + Math.floor(heatHash01(seed + 91) * 5);
    const spacing = ignite / (attempts + 1);
    for (let index = 0; index < attempts; index++) {
      const event = seed + index * 31.7;
      const onset = spacing * (index + .53 + heatHash01(event) * .69);
      const span = Math.min(spacing * .86, .062 + .13 * heatHash01(event + 7));
      const flicker = smoothRange(age, onset, onset + span * .20) * (1 - smoothRange(age, onset + span * .52, onset + span));
      glow = Math.max(glow, (.37 + .56 * heatHash01(event + 14)) * flicker);
    }
    return glow;
  }

  function drawGeneratorArc(c, seed, radius, length, color, strength) {
    const arc = new Path2D();
    arc.moveTo(-length, 0);
    for (let n = 1; n <= 8; n++) {
      const progress = n / 8;
      const px = (progress * 2 - 1) * length;
      const py = (heatHash01(seed + n * 2.19) - .5) * radius * .21 * Math.sin(Math.PI * progress);
      arc.lineTo(px, py);
      if (n === 3 || n === 5 && heatHash01(seed + 5.3) > .40) {
        const side = heatHash01(seed + n) > .5 ? 1 : -1;
        const branch = radius * (.045 + .06 * heatHash01(seed + n * 2.7));
        arc.lineTo(px + branch * .55, py + side * branch);
        arc.lineTo(px + branch, py + side * branch * .82);
        arc.lineTo(px, py);
      }
    }
    c.lineCap = "round";
    c.lineJoin = "round";
    c.strokeStyle = color;
    c.lineWidth = Math.max(2, radius * .047);
    c.globalAlpha = strength * .26;
    c.stroke(arc);
    c.lineWidth = Math.max(1.25, radius * .018);
    c.globalAlpha = strength * .68;
    c.stroke(arc);
    c.strokeStyle = "#ebf9ff";
    c.lineWidth = Math.max(.85, radius * .008);
    c.globalAlpha = strength * .94;
    c.stroke(arc);
  }

  const generatorContacts = [
    { x: 0, y: 0, length: .30, angle: .13 },
    { x: -.23, y: -.22, length: .19, angle: -.73 },
    { x: .23, y: -.18, length: .18, angle: .82 },
    { x: -.24, y: .20, length: .17, angle: .69 },
    { x: .21, y: .23, length: .18, angle: -.76 },
  ];

  function drawGenerator(c, age, x, y, width, height, color, brightness, standby, shutdownProgress, shutdownAge, roomSeed) {
    const radius = Math.min(width, height);
    c.save();
    c.globalCompositeOperation = "lighter";
    if (standby) {
      const status = .54 + .46 * (.5 + .5 * Math.cos(age * 2.4));
      // Keep the warm standby glow along the outer generator frame so the red
      // power-off token stays visually crisp and never mimics bright power-on bolts.
      drawLightPool(c, x, y, radius * .46, radius * .33, color, brightness * (.24 + status * .10));
      for (const side of [-1, 1]) {
        const railX = x + side * radius * .37;
        drawLightPool(c, railX, y, radius * .085, radius * .24, color, brightness * (.38 + status * .14));
        for (const end of [-1, 1]) {
          drawLightPool(c, railX, y + end * radius * .17, radius * .055, radius * .038, "#ff9046",
            brightness * (.32 + status * .16));
        }
      }
      c.restore();
      return;
    }

    const charge = smoothRange(age, .32, 3.1);
    const strength = brightness * (.20 + charge * .58);
    const time = age - .42 * shutdownAge * shutdownProgress;
    drawLightPool(c, x, y, radius * .35, radius * .29, color, strength * .15);
    generatorContacts.forEach((contact, index) => {
      const ticks = time * (5.6 + index * .55) + index * .31;
      const event = Math.floor(ticks);
      const seed = event * 29.3 + index * 318.91 + roomSeed;
      const flicker = heatHash01(seed);
      const threshold = (index === 0 ? .72 : .84) - charge * .18 + shutdownProgress * .16;
      if (flicker <= threshold || shutdownProgress >= .94) return;
      const phase = ticks - event;
      const burst = smoothRange(phase, 0, .14) * (1 - smoothRange(phase, .54 + flicker * .22, 1));
      const amplitude = strength * burst * (.52 + flicker * .32);
      const arcX = x + radius * contact.x;
      const arcY = y + radius * contact.y;
      drawLightPool(c, arcX, y + radius * contact.y, radius * .18, radius * .14, color, amplitude * .24);
      c.save();
      c.translate(arcX, arcY);
      c.rotate(contact.angle + (heatHash01(seed + 1) - .5) * .28);
      drawGeneratorArc(c, seed, radius, radius * contact.length * .88, color, amplitude * .78);
      c.restore();
    });
    c.restore();
  }

  function drawShipFire(c, burns, age, diameter, brightness, asset) {
    c.globalCompositeOperation = "lighter";
    for (const { fireAt, px, py, room, strength } of burns) {
      const elapsed = age - fireAt;
      if (elapsed < 0) continue;
      const fire = ctx.resolveRoomGifRenderConfig("fire", elapsed, 1, { gifAssetPath: asset, compactFrame: true }).frame;
      if (!fire) continue;
      const spanX = room?.width ?? diameter * strength * .21;
      const spanY = room?.height ?? diameter * strength * .23;
      c.save();
      const clipped = !room || (room.path2d ? (c.clip(room.path2d), true) : ctx.clipToPolygon(room.polygon));
      if (clipped) {
        c.globalAlpha = brightness * saturate(elapsed / .65) * .85;
        c.drawImage(fire, room?.minX ?? px - spanX / 2, room?.minY ?? py - spanY / 2, spanX, spanY);
      }
      c.restore();
    }
  }

  let shipScene;

  function getShipFlashGroups(settings, byId, cues, roomBurns, poweredRooms) {
    const byRoom = new Map();
    const groups = [];
    for (const { roomIds } of settings) {
      const path = new Path2D();
      const group = { path, startsAt: cues ? Infinity : 0 };
      if (poweredRooms) {
        group.poweredPath = new Path2D();
        group.poweredRoomIds = [];
      }
      for (const id of roomIds) {
        const room = byId.get(id);
        if (!room || byRoom.has(id)) continue;
        byRoom.set(id, group);
        ctx.appendPolygonPath(room.polygon, true, path);
        if (poweredRooms?.has(id)) {
          ctx.appendPolygonPath(room.polygon, true, group.poweredPath);
          group.poweredRoomIds.push(id);
        }
        group.startsAt = Math.min(group.startsAt, roomBurns?.get(id)?.fireAt ?? Infinity);
      }
      groups.push(group);
    }
    for (const cue of cues ?? []) {
      const group = byRoom.get(cue.room?.id);
      if (group) group.startsAt = Math.min(group.startsAt, cue.time);
    }
    return { byRoom, groups };
  }

  function drawIntruderAlertGroups(c, groups, age, brightness) {
    c.save();
    c.fillStyle = "#ff2d2d";
    groups.forEach((group, index) => {
      if (age < group.startsAt) return;
      const onset = smoothRange(age, group.startsAt, group.startsAt + .35);
      c.globalAlpha = brightness * onset * intruderPulse(age + index * .267);
      c.fill(group.path);
    });
    c.restore();
  }

  function drawHullFlickerGroups(c, groups, age, intensity, opacity) {
    c.save();
    c.fillStyle = "#f0ebbe";
    const alpha = c.globalAlpha * opacity;
    groups.forEach((group, index) => {
      const phase = age * (1 + index * .038) + .43 * index;
      const { flickerIntensity } = computeHullFlickerGate(phase, 1, intensity, `hull-group-${index}`);
      if (flickerIntensity <= .015) return;
      c.globalAlpha = alpha * Math.min(.4, flickerIntensity);
      c.fill(group.path);
    });
    c.restore();
  }

  let standaloneLightGroups;

  function getStandaloneLightGroups(boardId, settings, canvas) {
    const tick = Math.floor(performance.now() / 250);
    if (standaloneLightGroups?.boardId === boardId && standaloneLightGroups.settings === settings &&
        standaloneLightGroups.tick === tick && standaloneLightGroups.width === canvas.width &&
        standaloneLightGroups.height === canvas.height) return standaloneLightGroups.groups;
    const ids = new Set(settings.flatMap(group => group?.roomIds ?? []));
    const byId = new Map();
    for (const room of ctx.getBoard(boardId)?.rooms ?? []) {
      if (!ids.has(room.id)) continue;
      const metrics = ctx.getRoomRenderMetrics(room, boardId);
      if (metrics.polygon.length >= 3) byId.set(room.id, metrics);
    }
    const { groups } = getShipFlashGroups(settings.filter(group => Array.isArray(group?.roomIds)), byId);
    standaloneLightGroups = { boardId, settings, tick, width: canvas.width, height: canvas.height, groups };
    return groups;
  }

  function buildPolygonPath2D(polygon) {
    if (!Array.isArray(polygon) || polygon.length < 3) return null;
    const path = new Path2D();
    path.moveTo(polygon[0][0], polygon[0][1]);
    for (let i = 1; i < polygon.length; i += 1) {
      path.lineTo(polygon[i][0], polygon[i][1]);
    }
    path.closePath();
    return path;
  }

  let shipRoomMetricsCache;

  function getShipRoomMetricsMap(boardId, rooms, canvas = ctx.canvas) {
    const width = canvas?.width ?? 0;
    const height = canvas?.height ?? 0;
    if (ctx.state?.alignMode) {
      shipRoomMetricsCache = null;
    } else if (shipRoomMetricsCache
        && shipRoomMetricsCache.boardId === boardId
        && shipRoomMetricsCache.rooms === rooms
        && shipRoomMetricsCache.width === width
        && shipRoomMetricsCache.height === height) {
      return shipRoomMetricsCache.byId;
    }
    const byId = new Map();
    for (const room of rooms) {
      const m = ctx.getRoomRenderMetrics(room, boardId);
      if (!m || !Array.isArray(m.polygon) || m.polygon.length < 3) continue;
      byId.set(room.id, { ...m, id: room.id, path2d: buildPolygonPath2D(m.polygon) });
    }
    if (!ctx.state?.alignMode) {
      shipRoomMetricsCache = { boardId, rooms, width, height, byId };
    }
    return byId;
  }

  function getShipScene(sequence, detonations, age, rooms, boardId, x, y, width, height, canvas = ctx.canvas) {
    // Only refresh periodically while editing alignment; during live playback keep
    // the scene cached across snapshots using stable structural keys so we never
    // rebuild 60 room metrics + Path2Ds 4x/sec or on every live-sync snapshot.
    const tick = ctx.state?.alignMode ? Math.floor(age * 4) : 0;
    const litCount = sequence?.litRoomIds?.length ?? -1;
    const seqKey = sequence
      ? `${sequence.seed ?? 0}:${sequence.durationMs ?? 0}:${detonations.length}:${litCount}:${sequence.explosionRoomIds?.length ?? 0}:${sequence.aftermathRoomIds?.length ?? 0}`
      : `default:${detonations.length}`;
    if (shipScene && shipScene.seqKey === seqKey && shipScene.tick === tick && shipScene.boardId === boardId &&
        shipScene.rooms === rooms && shipScene.x === x && shipScene.y === y &&
        shipScene.width === width && shipScene.height === height) return shipScene;
    const fx = window.TT_BEAMER_EFFECT_SEQUENCE;
    const aftermathIds = sequence?.aftermathRoomIds ?? [];
    const sparkBursts = sequence?.sparkBursts ?? [];
    const sparkIds = new Set([...sparkBursts.map(burst => burst.roomId), ...(sequence?.afterSparkRoomIds ?? [])]);
    const flashGroups = boardId && sequence?.flashGroups?.length ? sequence.flashGroups : null;
    const flashRooms = new Set(flashGroups?.flatMap(group => group.roomIds));
    const isTarget = room => sequence ? sequence.explosionRoomIds.includes(room.id) : /^\d{3}$/.test(room.name);
    const roomMetricsById = getShipRoomMetricsMap(boardId, rooms, canvas);
    const metrics = [];
    for (const room of rooms) {
      const target = isTarget(room);
      if (!target && !aftermathIds.includes(room.id) && !sparkIds.has(room.id) && !flashRooms.has(room.id)) continue;
      const cached = roomMetricsById.get(room.id);
      if (!cached) continue;
      metrics.push({ ...cached, target });
    }
    const byId = new Map(metrics.map(room => [room.id, room]));
    const cues = planShipDetonations(detonations, x, y, width, height, metrics.filter(room => room.target), flashGroups);
    const roomBurns = new Map();
    for (const cue of cues) {
      const key = cue.room?.id ?? String(cue.time);
      if (!roomBurns.has(key)) roomBurns.set(key, { ...cue, fireAt: fx.shipFireStart(sequence, key, cue.time) });
    }
    for (const room of metrics) {
      if (aftermathIds.includes(room.id) && !roomBurns.has(room.id)) {
        roomBurns.set(room.id, { room, fireAt: fx.shipFireStart(sequence, room.id) });
      }
    }
    shipScene = { seqKey, sequence, tick, boardId, rooms, x, y, width, height, cues, roomBurns, byId,
      flash: flashGroups && getShipFlashGroups(flashGroups, byId, cues, roomBurns,
        sequence.powerLightAnimationIds ? new Set(sequence.litRoomIds) : null),
      sparks: sparkBursts.map(burst => ({ ...burst, room: byId.get(burst.roomId) })),
      aftermath: aftermathIds.map(id => roomBurns.get(id)).filter(Boolean) };
    return shipScene;
  }

  function drawShipBreakup(c, age, x, y, width, height, brightness, density, boardId, sequence, abortFade) {
    const left = x - width / 2;
    const top = y - height / 2;
    const diameter = Math.min(width, height);
    const fx = window.TT_BEAMER_EFFECT_SEQUENCE;
    const collapse = fx.jumpAbortFrame(sequence, age * 1000);
    if (collapse && collapse.progress < 1) {
      const { warp, brightness: jumpBrightness, nominalBrightness = jumpBrightness } = sequence.abortedJump;
      const early = 1 - smoothRange(collapse.startAge, 0, warp.durationMs / 2500);
      const seconds = collapse.elapsedMs / 1000;
      // An interrupted startup can sputter, but starts from the actual light level.
      const sputter = early * .29 * smoothRange(seconds, .12, 1.3) * (1 - smoothRange(seconds, 2.2, 6));
      const warpBrightness = jumpBrightness + Math.max(0, nominalBrightness - jumpBrightness) * sputter;
      c.save();
      drawHyperspace(c, collapse.age, { left, top, width, height }, warpBrightness * abortFade, density, boardId, warp, collapse);
      c.restore();
    }
    if (age < 0 || (boardId && !ctx.clipToInsideShip(boardId))) return;

    const baseAlpha = c.globalAlpha * brightness * (collapse?.handoff ?? 1);
    const powerFadeMs = fx.powerFadeEnd(sequence);
    const failureSeconds = sequence ? Math.max(.001, powerFadeMs / 1000) : 7.8;
    const failing = saturate(age / failureSeconds);
    c.globalCompositeOperation = "source-over";
    c.globalAlpha = baseAlpha * (.03 + .31 * failing);
    c.fillStyle = "#100809";
    c.fillRect(left, top, width, height);

    const rooms = boardId ? (ctx.getBoard(boardId)?.rooms ?? []) : [];
    const activePowerOnly = Array.isArray(sequence?.powerLightAnimationIds);
    if (sequence && !activePowerOnly && age * 1000 < powerFadeMs) {
      drawShipLights(c, baseAlpha, rooms, boardId, id =>
        sequence.aftermathRoomIds.includes(id) ? fx.powerLevel(sequence, age * 1000, id) : 0);
    }
    const detonations = sequence?.detonations ?? shipDetonations;
    if (age < Math.min(detonations[0].time, sequence?.sparkBursts?.[0]?.time ?? Infinity)) return;
    const scene = getShipScene(sequence, detonations, age, rooms, boardId, x, y, width, height, c.canvas);
    if (scene.flash && sequence?.intruderAlertIntensity > 0) {
      drawIntruderAlertGroups(c, scene.flash.groups, age, baseAlpha * sequence.intruderAlertIntensity);
    }
    const afterLastWave = sequence && age >= sequence.durationMs / 1000 && scene.aftermath.length;
    const visibleFires = afterLastWave ? scene.aftermath : scene.roomBurns.values();
    drawShipFire(c, visibleFires, age, diameter, baseAlpha, sequence?.fireGif);

    for (const cue of scene.cues) {
      const elapsed = age - cue.time;
      if (elapsed < 0 || elapsed >= (cue.duration ?? 1.1)) continue;
      const profile = blastProfiles[cue.style] ?? blastProfiles.shockwave;
      const flash = saturate(baseAlpha * cue.strength * (cue.brightness ?? 1) * profile.flash * Math.exp(-elapsed * 10));
      const group = scene.flash?.byRoom.get(cue.room?.id);
      if (activePowerOnly) {
        const level = Math.max(0, ...(group?.poweredRoomIds ?? []).map(id => fx.powerLevel(sequence, age * 1000, id)));
        if (level > 0) {
          c.globalCompositeOperation = "screen";
          c.globalAlpha = flash * level;
          c.fillStyle = profile.core;
          c.fill(group.poweredPath);
        }
        c.save();
        if (cue.room?.path2d) c.clip(cue.room.path2d);
        else if (cue.room) ctx.clipToPolygon(cue.room.polygon);
        drawDetonation(c, cue, elapsed, diameter, baseAlpha, density, profile);
        c.restore();
        continue;
      }
      if (scene.flash) {
        if (!cue.room) continue;
        c.save();
        if (group) c.clip(group.path);
        else if (cue.room.path2d) c.clip(cue.room.path2d);
        else ctx.clipToPolygon(cue.room.polygon);
      }
      c.globalCompositeOperation = "screen";
      c.globalAlpha = flash;
      c.fillStyle = profile.core;
      // The calibrated hull can extend beyond the effect bounds.
      if (boardId) c.fillRect(0, 0, c.canvas.width, c.canvas.height);
      else c.fillRect(left, top, width, height);
      drawDetonation(c, cue, elapsed, diameter, baseAlpha, density, profile);
      if (scene.flash) c.restore();
    }
    if (sequence?.sparkIntensity > 0) drawLocalSparks(c, scene.sparks, age, baseAlpha, density, sequence.sparkIntensity);
    if (sequence?.afterSparkIntensity > 0) {
      const afterSparks = fx.shipAfterSparks(sequence, age).map(burst => ({ ...burst, room: scene.byId.get(burst.roomId) }));
      drawLocalSparks(c, afterSparks, age, baseAlpha, density, sequence.afterSparkIntensity);
    }
  }

  const hyperspaceSurfaces = new WeakMap();

  function getHyperspaceSurface(canvas, region, boardId) {
    const { left, top, width, height } = region;
    const polygons = boardId ? ctx.getPlayAreaClipPolygons(boardId)
      : [[[left, top], [left + width, top], [left + width, top + height], [left, top + height]]];
    if (!polygons.length) return;
    const regionKey = boardId ? "" : `${left},${top},${width},${height}`;
    const cached = hyperspaceSurfaces.get(canvas);
    if (cached?.canvasWidth === canvas.width && cached.canvasHeight === canvas.height
      && (boardId ? cached.polygons === polygons : cached.regionKey === regionKey)) return cached;

    const path = new Path2D();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const polygon of polygons) {
      path.moveTo(...polygon[0]);
      for (const [x, y] of polygon) {
        path.lineTo(x, y);
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      path.closePath();
    }
    const bounds = { left: minX, top: minY, width: maxX - minX, height: maxY - minY };
    const feather = Math.min(bounds.width, bounds.height) * .048;
    // Cache the calibrated mask and glow. During playback only the small light layer moves.
    const scale = Math.min(.5, 960 / Math.max(canvas.width, canvas.height));
    const [layer, mask, sprite] = Array.from({ length: 3 }, () => {
      const buffer = document.createElement("canvas");
      buffer.width = Math.ceil(canvas.width * scale);
      buffer.height = Math.ceil(canvas.height * scale);
      return buffer;
    });
    const paint = layer.getContext("2d");
    const scaleX = layer.width / canvas.width;
    const scaleY = layer.height / canvas.height;
    paint.save();
    paint.scale(scaleX, scaleY);
    paint.fill(path, "evenodd");
    paint.restore();
    const maskCtx = mask.getContext("2d");
    maskCtx.filter = `blur(${Math.max(.75, feather * .22 * scale)}px)`;
    maskCtx.drawImage(layer, 0, 0);

    const glow = sprite.getContext("2d");
    glow.scale(scaleX, scaleY);
    glow.lineJoin = "round";
    for (let i = 12; i >= 1; i--) {
      glow.strokeStyle = i > 5 ? "#286eff" : "#62b5ff";
      glow.globalAlpha = .025 + (1 - i / 12) * .15;
      glow.lineWidth = feather * i / 6;
      glow.stroke(path);
    }
    const surface = { polygons, regionKey, canvasWidth: canvas.width, canvasHeight: canvas.height,
      bounds, feather, layer, mask, paint, sprite, scaleX, scaleY };
    hyperspaceSurfaces.set(canvas, surface);
    return surface;
  }

  function drawHyperspaceHull(c, age, sprite, intensity, pulseHz) {
    const pulse = .5 + .5 * Math.cos(age * 2 * Math.PI * pulseHz);
    c.save();
    c.globalCompositeOperation = "screen";
    c.globalAlpha = saturate(intensity * (.38 + .62 * pulse));
    c.drawImage(sprite, 0, 0, c.canvas.width, c.canvas.height);
    c.restore();
  }

  const hyperspaceParticles = Array.from({ length: 108 }, (_, i) => {
    const seed = i * 117.3;
    return {
      layer: i % 3,
      speed: .57 + .94 * heatHash01(seed + 1),
      launch: .68 * heatHash01(seed + 2) ** 1.75,
      lane: heatHash01(seed + 3),
      phase: 2 * Math.PI * heatHash01(seed + 4),
      drift: .007 + .021 * heatHash01(seed + 5),
      radius: .72 + 1.3 * heatHash01(seed + 6) ** 2,
      tail: heatHash01(seed + 7) ** 2,
    };
  });
  let particleSprites;

  function getHyperspaceParticleSprites() {
    if (!particleSprites) {
      particleSprites = ["#9ccfff", "#def2ff"].map(color => {
        const sprite = document.createElement("canvas");
        sprite.width = sprite.height = 32;
        const g = sprite.getContext("2d");
        const glow = g.createRadialGradient(16, 16, 0, 16, 16, 16);
        glow.addColorStop(0, color);
        glow.addColorStop(.24, color);
        glow.addColorStop(.48, "rgba(91,170,255,.38)");
        glow.addColorStop(1, "transparent");
        g.fillStyle = glow;
        g.fillRect(0, 0, 32, 32);
        return sprite;
      });
    }
    return particleSprites;
  }

  function warmHyperspace(boardId, { minX, minY, width, height }) {
    getHyperspaceParticleSprites();
    getPowerLampSprite();
    getHyperspaceSurface(ctx.canvas, { left: minX, top: minY, width, height }, boardId);
  }

  function warmShipBreakup(boardId, profile) {
    getPowerLampSprite();
    // Pre-build blast bloom sprites so first explosion wave creates zero canvases on the draw tick.
    const scratch = document.createElement("canvas");
    scratch.width = scratch.height = 1;
    const sc = scratch.getContext("2d");
    if (sc) {
      for (const p of Object.values(blastProfiles)) {
        drawBlastBloom(sc, 0, 0, 1, p, 0, true);
        drawBlastBloom(sc, 0, 0, 1, p, 0, false);
      }
    }
    const rooms = boardId ? ctx.getBoard(boardId)?.rooms : null;
    if (Array.isArray(rooms) && rooms.length && ctx.canvas?.width && ctx.canvas?.height) {
      getShipRoomMetricsMap(boardId, rooms, ctx.canvas);
    }
    const animations = profile?.animations ?? [];
    for (const def of animations) {
      if (def?.assetRef === "warning-beacons" && def.sequence) {
        const bw = def.sequence.beaconBeamWidth ?? 41;
        const baseColor = def.colorHex || "#ff2d2d";
        warningBeaconSprite(baseColor, bw, false);
        const beamOnlyIds = new Set(def.sequence.beaconBeamOnlyRoomIds ?? []);
        for (const [roomId, col] of Object.entries(def.sequence.beaconColorsByRoom ?? {})) {
          warningBeaconSprite(col || baseColor, bw, beamOnlyIds.has(roomId));
        }
      }
      if (def?.assetRef === "ship-breakup" && typeof def.sequence?.fireGif === "string") {
        ctx.warmCompactGifFrames?.(def.sequence.fireGif);
      }
    }
  }

  function drawHyperspaceParticles(c, age, buildup, charge, cruiseSpeed, start, span, top, height, density, energy, trailScale,
    cutoff = age) {
    const sprites = getHyperspaceParticleSprites();
    const jumpAge = Math.max(0, cutoff - buildup);
    let drive = buildup * (.053 * charge + .18 * charge ** 4)
      + .26 * (1 - Math.exp(-jumpAge * 4)) + jumpAge * cruiseSpeed;
    if (cutoff < age) {
      // Keep the speed reached at the failure even if the slowing clock passes ignition.
      const velocity = cutoff < buildup ? .053 + .72 * charge ** 3 : cruiseSpeed + 1.04 * Math.exp(-jumpAge * 4);
      drive += (age - cutoff) * velocity;
    }
    const stretch = .105 * saturate((charge - .43) / .57) ** 2 * trailScale;
    const count = Math.min(hyperspaceParticles.length, Math.max(18, Math.round(108 * density)));
    c.save();
    c.globalCompositeOperation = "screen";
    for (let i = 0; i < count; i++) {
      const grain = hyperspaceParticles[i];
      const distance = drive * grain.speed - grain.launch;
      if (distance < 0) continue;
      // The entire tail clears the far edge before the particle re-enters.
      const head = distance % 1.21 - .015;
      const tail = stretch * grain.tail * grain.speed;
      if (head > 1.014 + tail) continue;
      const x = start + span * head;
      const curve = grain.phase + head * 4.7;
      const y = top + height * (grain.lane + Math.sin(curve) * grain.drift);
      const size = Math.max(1.15, height * .00355) * grain.radius;
      const light = energy * (.44 + .24 * grain.layer) * (.79 + .21 * Math.cos(age * 3 + grain.phase));
      if (tail > .005) {
        const tailX = x - span * tail;
        const tailY = top + height * (grain.lane + Math.sin(curve - tail * 4.7) * grain.drift);
        c.globalAlpha = light * .37;
        c.fillStyle = "#7bb9ff";
        c.beginPath();
        c.moveTo(tailX, tailY);
        c.quadraticCurveTo((tailX + x) / 2, (tailY + y) / 2 + size * .5, x, y + size * .77);
        c.lineTo(x, y - size * .77);
        c.quadraticCurveTo((tailX + x) / 2, (tailY + y) / 2 - size * .5, tailX, tailY);
        c.fill();
      }
      c.globalAlpha = light;
      const radius = size * 2.25;
      c.drawImage(sprites[grain.layer === 0 ? 0 : 1], x - radius, y - radius, radius * 2, radius * 2);
    }
    c.restore();
  }

  function smoothRange(value, from, to) {
    const t = saturate((value - from) / (to - from));
    return t * t * (3 - 2 * t);
  }

  function drawHyperspacePulse(c, x, top, width, height, direction, travel, intensity) {
    const edge = x + direction * width * (.62 - 1.24 * travel);
    const leadingEdge = edge - direction * width * .09;
    const trailingEdge = edge + direction * width * .23;
    const front = c.createLinearGradient(leadingEdge, top, trailingEdge, top);
    front.addColorStop(0, "rgba(168,222,255,0)");
    front.addColorStop(.28, "#f5fbff");
    front.addColorStop(.52, "rgba(90,183,255,.64)");
    front.addColorStop(1, "rgba(70,107,230,0)");
    c.globalAlpha = intensity * (1 - travel * .68);
    c.fillStyle = front;
    c.fillRect(Math.min(leadingEdge, trailingEdge), top, width * .32, height);
  }

  function drawFailingJumpPulse(c, collapse, x, top, width, height, direction, seed, brightness, charge) {
    const total = Math.floor(collapse.durationMs / 2500);
    if (!total) return;
    const phase = collapse.progress * total;
    const index = Math.floor(phase);
    const seedForPulse = seed + index * 149.4;
    const start = .16 + .14 * heatHash01(seedForPulse);
    const length = .47 + .19 * heatHash01(seedForPulse + 1);
    const wave = saturate((phase - index - start) / length);
    if (wave === 0 || wave === 1) return;
    const failing = collapse.progress;
    const drive = .46 + .54 * charge;
    const power = (.42 - .26 * failing) * Math.sin(Math.PI * wave) * (1 - .87 * failing ** 2) * drive;
    const travel = wave * (1 - .49 * failing) * (1 - wave * failing * .23) * drive;
    drawHyperspacePulse(c, x, top, width, height, direction, travel, brightness * power);
  }

  function drawHyperspace(c, age, region, brightness, density, boardId, sequence, collapse = null) {
    const surface = getHyperspaceSurface(c.canvas, region, boardId);
    if (!surface) return;
    const { bounds, feather, layer, mask, paint } = surface;
    const { left, top, width, height } = bounds;
    const x = left + width / 2;
    const y = top + height / 2;
    const fieldTop = top - feather;
    const fieldHeight = height + 2 * feather;
    const buildup = sequence ? sequence.durationMs / 1000 : 3.12;
    const jumpAge = age - buildup;
    const cutoff = collapse?.startAge ?? age;
    const charge = saturate(cutoff / buildup);
    const progress = collapse?.progress ?? 0;
    const failureAge = (collapse?.elapsedMs ?? 0) / 1000;
    const instability = smoothRange(progress, 0, .65);
    const flutter = instability * Math.sin(failureAge * 7.7 + Math.sin(failureAge * 1.1)) ** 4;
    const tailPower = 1 - smoothRange(progress, .89, 1);
    const particlePower = tailPower * (1 - .62 * progress) * (1 - .45 * flutter);
    const hullPower = tailPower * (1 - .48 * progress) * (1 - .58 * flutter);
    const washPower = tailPower * (1 - .75 * progress) * (1 - .36 * flutter);
    const decay = cutoff < buildup ? 1 : Math.exp(-Math.max(0, jumpAge) * 1.6);
    const wake = sequence ? .65 + .35 * decay : decay;
    const base = c.globalAlpha * brightness;
    const direction = sequence?.pulseDirection ?? 1;
    const startEdge = direction < 0 ? left : left + width;
    const directionWidth = -direction * width;
    paint.clearRect(0, 0, layer.width, layer.height);
    paint.save();
    paint.scale(surface.scaleX, surface.scaleY);
    const light = paint.createLinearGradient(startEdge, y, startEdge + directionWidth, y);
    light.addColorStop(0, "rgba(127,203,255,.60)");
    light.addColorStop(.23, "rgba(62,133,244,.42)");
    light.addColorStop(.68, "rgba(29,78,194,.28)");
    light.addColorStop(1, "rgba(16,39,132,.18)");
    const flicker = !sequence || sequence.powerFlicker
      ? 1 - (.12 + charge * .32) * Math.max(0, Math.sin(age * 20.1) * Math.sin(age * 32.7))
      : 1;
    paint.globalAlpha = base * (.28 + .66 * charge ** 2) * wake * flicker * washPower;
    paint.fillStyle = light;
    paint.fillRect(left - feather, fieldTop, width + 2 * feather, fieldHeight);
    if (sequence?.powerFlicker && sequence.lightFlickerAmount > 0 && boardId) {
      c.save();
      const fx = window.TT_BEAMER_EFFECT_SEQUENCE;
      drawShipLights(c, base * (.62 + charge * .38), ctx.getBoard(boardId)?.rooms ?? [], boardId, id => {
        const index = sequence.lightRoomIds.indexOf(id);
        if (index < 0) return 0;
        const light = fx.hyperspaceLightLevel(sequence, age, id, cutoff);
        if (!collapse || !light) return light;
        const failure = .25 + .64 * heatHash01(sequence.seed + index * 37.2);
        const sputter = Math.sin(failureAge * 9.2 + index * 1.9) ** 4;
        return light * (1 - smoothRange(progress, failure, failure + .11)) * (1 - .76 * instability * sputter);
      });
      c.restore();
    }

    if (particlePower > 0) {
      drawHyperspaceParticles(paint, age, buildup, charge, sequence?.cruiseSpeed ?? 2.2, startEdge, directionWidth,
        fieldTop, fieldHeight, density, base * wake * flicker * (.56 + .44 * charge) * particlePower,
        1 - smoothRange(progress, .04, .94), cutoff);
    }

    if (cutoff >= buildup && jumpAge < .34) {
      paint.globalAlpha = base * .49 * Math.exp(-jumpAge * 13);
      paint.fillStyle = "#e7f6ff";
      paint.fillRect(left - feather, fieldTop, width + 2 * feather, fieldHeight);
    }
    const travelSeconds = sequence?.jumpPulseTravelSec ?? .77;
    const pulses = [
      { time: buildup, strength: .9, direction, travelSeconds },
      { time: buildup + .22, strength: .42, direction, travelSeconds },
      ...(sequence?.chargePulses ?? []),
      ...(sequence ? window.TT_BEAMER_EFFECT_SEQUENCE.cruisePulses(sequence, cutoff) : []),
    ];
    for (const pulse of pulses) {
      const travel = (age - pulse.time) / (pulse.travelSeconds ?? .77);
      if (pulse.time > cutoff || travel < 0 || travel >= 1) continue;
      drawHyperspacePulse(paint, x, fieldTop, width, fieldHeight, pulse.direction, travel,
        base * pulse.strength * flicker * (1 - smoothRange(progress, 0, .23)));
    }
    if (collapse) drawFailingJumpPulse(paint, collapse, x, fieldTop, width, fieldHeight, direction, sequence.seed, base * flicker, charge);
    paint.restore();
    paint.save();
    paint.globalCompositeOperation = "destination-in";
    paint.drawImage(mask, 0, 0);
    paint.restore();
    c.save();
    c.globalAlpha = 1;
    c.drawImage(layer, 0, 0, c.canvas.width, c.canvas.height);
    c.restore();
    if (sequence?.hullGlow > 0) {
      drawHyperspaceHull(c, age, surface.sprite,
        base * sequence.hullGlow * (.54 + charge * .46) * hullPower, sequence.hullPulseHz ?? .50);
    }
    if (sequence?.showCountdown && (!collapse || collapse.wasRunning) &&
        cutoff >= (sequence.countdownStartMs ?? 0) / 1000 && cutoff - buildup < .55) {
      const step = Math.max(0, Math.ceil(buildup - cutoff));
      const phase = saturate(step + cutoff - buildup);
      c.globalAlpha = base * (.85 + .15 * Math.cos(phase * Math.PI)) * (1 - smoothRange(progress, 0, .25));
      c.fillStyle = "#dff2ff";
      c.font = `700 ${Math.round(Math.min(width, height) * .17)}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(String(step), x, y);
    }
  }

  function drawEffectVisual(type, age, intensity, room, roomMetrics = null, options = {}) {
    const c = options.canvasContext ?? ctx.canvasCtx;
    const canvas = options.canvasContext?.canvas ?? ctx.canvas;
    const w = canvas.width;
    const h = canvas.height;
    const roomCenter = room ? ctx.getRoomLabelPosition(room, ctx.state.boardId) : { x: 0.5, y: 0.5 };
    const roomX = roomMetrics?.centerX ?? roomCenter.x * w;
    const roomY = roomMetrics?.centerY ?? roomCenter.y * h;
    const roomRadius = roomMetrics?.radius ?? room?.radius * Math.min(w, h) ?? Math.min(w, h) * 0.08;
    const roomWidth = roomMetrics?.width ?? roomRadius * 2;
    const roomHeight = roomMetrics?.height ?? roomRadius * 2;
    const roomMinX = roomMetrics?.minX ?? roomX - roomWidth / 2;
    const roomMinY = roomMetrics?.minY ?? roomY - roomHeight / 2;
    const visualCaps = ctx.getRuntimeVisualCaps();
    const shutdown = saturate(options.shutdownProgress ?? 0);
    if (type === "power-light") {
      const seed = roomEffectSeed(`${room?.id ?? ""}/${options.slimeInstanceId ?? ""}`);
      const warmup = powerWarmup(age, seed, options.powerWarmupMinMs ?? 650, options.powerWarmupMaxMs ?? 1150);
      const spark = .07 + heatHash01(seed + 61) * .17;
      const dip = smoothRange(shutdown, spark, spark + .06) * (1 - smoothRange(shutdown, spark + .12, spark + .22));
      const endSpark = .49 + heatHash01(seed + 77) * .19;
      const lastDip = smoothRange(shutdown, endSpark, endSpark + .055) * (1 - smoothRange(shutdown, endSpark + .10, endSpark + .21));
      const power = warmup * (1 - .34 * dip - .49 * lastDip);
      drawPowerLight(c, roomMinX, roomMinY, roomWidth, roomHeight, power * saturate(intensity * (options.opacity ?? 1)));
      return;
    }
    if (type === "generator-status" || type === "generator-standby") {
      const standby = type === "generator-standby";
      const defaultColor = standby ? "#ff8240" : "#7edcff";
      const tint = /^#[0-9a-f]{6}$/i.test(options.colorHex) ? options.colorHex : defaultColor;
      drawGenerator(c, age, roomX, roomY, roomWidth, roomHeight, tint,
        saturate(intensity * (options.opacity ?? 1)), standby, shutdown, options.shutdownElapsedSec ?? 0,
        roomEffectSeed(`${room?.id ?? ""}/${options.slimeInstanceId ?? ""}`));
      return;
    }
    if (type === "console-lighting") {
      const color = /^#[0-9a-f]{6}$/i.test(options.colorHex) ? options.colorHex : "#ff982e";
      drawConsoleLighting(c, age, roomMinX, roomMinY, roomWidth, roomHeight, color,
        saturate(intensity * (options.opacity ?? 1)), options.consoleLights);
      return;
    }
    if (type === "mechanical-docking" || type === "warning-beacons") {
      const brightness = saturate(intensity * (options.opacity ?? 1));
      if (!brightness || roomWidth <= 0 || roomHeight <= 0) return;
      const docking = type === "mechanical-docking";
      const fallbackColor = docking ? "#79caff" : "#ff382d";
      const color = /^#[0-9a-f]{6}$/i.test(options.colorHex) ? options.colorHex : fallbackColor;
      const draw = docking ? drawMechanicalDocking : drawWarningBeacons;
      draw(c, age, roomX, roomY, roomWidth, roomHeight, color, brightness, options);
      return;
    }
    if (type === "rotating-siren" || type === "ship-breakup" || type === "hyperspace-jump") {
      const brightness = saturate(intensity * (options.opacity ?? 1));
      if (!brightness && !options.effectSequence?.abortedJump?.brightness) return;
      c.save();
      if (type === "rotating-siren") {
        drawSiren(c, age, roomX, roomY, Math.hypot(roomWidth, roomHeight) * .66, brightness);
      } else if (type === "ship-breakup") {
        drawShipBreakup(c, age, roomX, roomY, roomWidth, roomHeight, brightness,
          visualCaps.nonCriticalDensityScale, options.shipBoardId, options.effectSequence, options.abortFade ?? 1);
      } else {
        drawHyperspace(c, age, { left: roomMinX, top: roomMinY, width: roomWidth, height: roomHeight }, brightness,
          visualCaps.nonCriticalDensityScale, options.shipBoardId, options.effectSequence);
      }
      c.restore();
      return;
    }

    if (type === "outside-space") {
      const immersive = options.outsideMode === "immersive";
      const speedInfluence = ctx.clampOutsideSpeed(options.outsideSpeed ?? 1);
      const speedFactor = (immersive ? 1.45 : 1) * (0.75 + speedInfluence * 0.45);
      const directionMultiplier = options.outsideDirection === "reverse" ? -1 : 1;
      const baseAlpha = c.globalAlpha;

      c.fillStyle = "#000";
      c.fillRect(0, 0, w, h);

      // Normalize starfield velocities & dimensions to the 1920px /output/ reference width so
      // Dashboard previews (smaller stage pixelWidth) match /output/ speed 1:1 while 1080p
      // /output/ stays bit-for-bit identical (widthScale === 1).
      const widthScale = w > 0 ? w / 1920 : 1;
      const parallaxLayers = immersive ? outsideSpaceLayers.immersive : outsideSpaceLayers.standard;
      const wrapWidth = w + 8 * widthScale;
      const boostedIntensity = intensity * (options.outsideIntensityBoost ?? 1);
      const intensityAlpha = 0.8 + boostedIntensity * 0.7;

      for (let layerIndex = 0; layerIndex < parallaxLayers.length; layerIndex += 1) {
        const layer = parallaxLayers[layerIndex];
        const starCount = Math.max(
          16,
          Math.min(
            visualCaps.outsideStarsPerLayer,
            Math.round(layer.density * boostedIntensity * visualCaps.nonCriticalDensityScale),
          ),
        );
        const layerOffset = age * (layer.speed * widthScale) * (0.8 + intensity * 0.75) * speedFactor * directionMultiplier;
        const layerWave = h * layer.wave;
        const layerAlpha = layer.alpha * intensityAlpha;
        const streakLength = (3.5 + layerIndex * 3.2 + speedInfluence * 4.2 + boostedIntensity * 2.8) * (immersive ? 1.25 : 1) * widthScale;
        const streakOffset = directionMultiplier < 0 ? -streakLength : 0;

        for (let i = 0; i < starCount; i += 1) {
          const seedX = ((i * 97.173 + layerIndex * 31.7) % 1000) / 1000;
          const seedY = ((i * 57.913 + layerIndex * 79.1) % 1000) / 1000;
          const progressRaw = (seedX * wrapWidth - layerOffset) % wrapWidth;
          const x = progressRaw < 0 ? progressRaw + wrapWidth : progressRaw;
          const y = seedY * h + Math.sin(age * 0.35 + i * 0.07 + layerIndex) * layerWave;
          const twinkle = (Math.sin(age * (2 + layerIndex * 0.7) + i * 0.9) + 1) / 2;
          const alpha = Math.min(0.95, layerAlpha * (0.75 + twinkle * 0.45));
          const size = Math.max(0.75, layer.size * (0.8 + (((i * 19.9) % 100) / 100) * 0.7) * widthScale);
          const streakWidth = Math.max(0.65, size * (0.65 + layerIndex * 0.08));

          // A horizontal stroke with butt caps is a rectangle. Use the
          // Canvas 2D rect fast path and keep the color strings constant.
          c.fillStyle = "#e8eeff";
          c.globalAlpha = baseAlpha * alpha * 0.72;
          c.fillRect(x + streakOffset, y - streakWidth / 2, streakLength, streakWidth);

          c.fillStyle = "#f5f8ff";
          c.globalAlpha = baseAlpha * alpha;
          c.fillRect(x, y, size, size);
        }
      }

      const expressLanes = Math.max(
        4,
        Math.min(22, Math.round((immersive ? 14 : 9) * boostedIntensity * visualCaps.nonCriticalDensityScale)),
      );
      const laneLength = (140 + speedInfluence * 55 + boostedIntensity * 70) * widthScale;
      const laneOffset = directionMultiplier < 0 ? -laneLength : 0;
      c.fillStyle = "#e0e9ff";
      for (let i = 0; i < expressLanes; i += 1) {
        const laneY = (((i * 63.17) % 1000) / 1000) * h;
        const pulse = ((age * (0.82 + i * 0.045)) % 1) * (w + 210 * widthScale);
        const laneAlpha = (0.04 + ((Math.sin(age * 4.6 + i) + 1) / 2) * 0.15) * (immersive ? 1.2 : 0.92);
        const laneWidth = Math.max(0.6, (0.8 + ((i % 3) + 1) * 0.38) * widthScale);
        const laneHeadX = directionMultiplier > 0 ? w - pulse : pulse;
        c.globalAlpha = baseAlpha * laneAlpha;
        c.fillRect(laneHeadX + laneOffset, laneY - laneWidth / 2, laneLength, laneWidth);
      }
      c.globalAlpha = baseAlpha;
      return;
    }

    if (type === "hull-flicker") {
      if (options.shipBoardId && options.flashGroups?.length) {
        drawHullFlickerGroups(c, getStandaloneLightGroups(options.shipBoardId, options.flashGroups, canvas),
          age, intensity, options.opacity ?? 1);
        return;
      }
      const flickerSeed = options.flickerSeed ?? room?.id ?? options.slimeInstanceId ?? "";
      const { isOnPeriod, flickerIntensity } = computeHullFlickerGate(age, 1, intensity, flickerSeed);
      const opacity = options.opacity ?? 1;

      const dipAlpha = isOnPeriod && flickerIntensity < 0.35 ? (0.35 - flickerIntensity) * 0.5 * intensity : 0;
      c.fillStyle = `rgba(0, 0, 0, ${Math.min(0.3, dipAlpha) * opacity})`;
      c.fillRect(0, 0, w, h);

      const tintHex = typeof options.flickerColorHex === "string" && /^#[0-9a-f]{6}$/i.test(options.flickerColorHex)
        ? options.flickerColorHex : null;
      const blend = tintHex
        ? Math.max(0, Math.min(1, Number.isFinite(options.flickerColorBlend) ? options.flickerColorBlend : 1))
        : 0;
      const tubeColor = blend > 0.002
        ? `${Math.round(240 + (parseInt(tintHex.slice(1, 3), 16) - 240) * blend)}, ${Math.round(235 + (parseInt(tintHex.slice(3, 5), 16) - 235) * blend)}, ${Math.round(190 + (parseInt(tintHex.slice(5, 7), 16) - 190) * blend)}`
        : "240, 235, 190";
      const overlayAlpha = Math.min(0.4 + 0.15 * blend, flickerIntensity * (1 + 0.25 * blend)) * opacity;
      if (overlayAlpha > 0.015 && isOnPeriod) {
        c.fillStyle = `rgba(${tubeColor}, ${overlayAlpha})`;
        c.fillRect(0, 0, w, h);
      }

      return;
    }

    if (type === "intruder-alert") {
      if (options.shipBoardId && options.flashGroups?.length) {
        const groups = getStandaloneLightGroups(options.shipBoardId, options.flashGroups, canvas);
        drawIntruderAlertGroups(c, groups, age, c.globalAlpha * intensity * (options.opacity ?? 1));
        return;
      }
      c.fillStyle = `rgba(255, 45, 45, ${intruderPulse(age) * intensity * (options.opacity ?? 1)})`;
      c.fillRect(0, 0, w, h);
      return;
    }

    if (type === "power-outage") {
      if (options.effectSequence?.kind === "power-outage") {
        // The live draw loop dims the actual room light layers. Show the
        // same timing on a lamp in the animation editor.
        if (!options.shipBoardId) {
          const level = window.TT_BEAMER_EFFECT_SEQUENCE.powerLevel(options.effectSequence, age * 1000, "preview");
          drawPowerLight(c, roomMinX, roomMinY, roomWidth, roomHeight, level * saturate(intensity * (options.opacity ?? 1)));
        }
        return;
      }
      const flickerSeed = options.flickerSeed ?? room?.id ?? options.slimeInstanceId ?? "";
      const { timeOffset, speedMul } = resolveFlickerSeedOffset(flickerSeed);
      const pulse = (Math.sin((age * speedMul + timeOffset) * 20) + 1) / 2;
      const opacity = options.opacity ?? 1;
      const alpha = (0.76 + pulse * 0.2) * opacity;
      c.fillStyle = `rgba(0, 0, 0, ${alpha})`;
      c.fillRect(0, 0, w, h);

      // Blue flash used to be `Math.random() > 0.88`, which fires at
      // a fixed ~12% per frame regardless of `age` — so the speed
      // slider had no visible effect (BACKLOG #10). Replace with a
      // deterministic age-driven noise: two incommensurate sine waves
      // multiplied to mimic randomness. Because `age` is already scaled
      // by the animation's speed (see drawInsideGlobalVisual /
      // drawRoomCodedVisual), the flash cadence now scales with speed.
      const { isOnPeriod } = computePowerOutageGate(age, 1, intensity, flickerSeed);
      if (isOnPeriod) {
        c.fillStyle = `rgba(122, 182, 255, ${0.15 * intensity * opacity})`;
        c.fillRect(0, 0, w, h);
      }
      return;
    }

    if (type === "slime-seep") {
      drawSlimeSeep(c, age, intensity, options.opacity ?? 1, room?.id ?? "", options.slimeInstanceId ?? "",
        roomX, roomY, roomWidth, roomHeight);
      return;
    }

    if (type === "special-slime") {
      const densityFactor = Number(options.densityFactor) || 1;
      const bands = Math.max(3, Math.round(9 * intensity * densityFactor * visualCaps.nonCriticalDensityScale));
      const brightness = intensity * (options.opacity ?? 1);
      for (let i = 0; i < bands; i += 1) {
        const wave = Math.sin(age * 1.8 + i * 0.9);
        const y = roomMinY + roomHeight * (0.14 + (i / Math.max(1, bands - 1)) * 0.72);
        const thickness = Math.max(4, roomHeight * 0.06);
        const startX = roomMinX - roomWidth * 0.15;
        const endX = roomMinX + roomWidth * 1.15;
        const gradient = c.createLinearGradient(startX, y, endX, y + thickness);
        gradient.addColorStop(0, `rgba(58, 255, 162, ${(0.08 + i * 0.01) * brightness})`);
        gradient.addColorStop(0.5, `rgba(132, 255, 196, ${(0.2 + wave * 0.06) * brightness})`);
        gradient.addColorStop(1, `rgba(41, 149, 92, ${(0.12 + i * 0.015) * brightness})`);
        c.fillStyle = gradient;
        c.beginPath();
        c.moveTo(startX, y + Math.sin(age + i) * 6);
        c.bezierCurveTo(
          roomX - roomWidth * 0.35,
          y + wave * 14,
          roomX + roomWidth * 0.3,
          y - wave * 12,
          endX,
          y + Math.cos(age * 1.2 + i) * 6,
        );
        c.lineTo(endX, y + thickness);
        c.lineTo(startX, y + thickness);
        c.closePath();
        c.fill();
      }
      return;
    }

    if (type === "solid-color") {
      const hex = typeof options.colorHex === "string" && /^#[0-9a-f]{6}$/i.test(options.colorHex)
        ? options.colorHex
        : "#ff0000";
      const r = parseInt(hex.slice(1, 3), 16);
      const g = parseInt(hex.slice(3, 5), 16);
      const b = parseInt(hex.slice(5, 7), 16);
      // Solid-color used to ignore `opacity` entirely and
      // squeezed brightness into `intensity * 0.8`, so the Live Editor's
      // opacity slider did nothing and intensity only shifted alpha by a
      // narrow fixed factor. Now both sliders modulate the fill alpha
      // directly (opacity × intensity, clamped to [0,1]) — same mental
      // model the user has for gif/mp4 rooms.
      const opacityOption = Number.isFinite(Number(options.opacity)) ? Number(options.opacity) : 1;
      const intensitySafe = Number.isFinite(intensity) ? intensity : 1;
      const alpha = Math.max(0, Math.min(1, opacityOption * intensitySafe));
      // clearRect-then-fillRect achieves the same "destination is
      // replaced, not blended" behaviour as `globalCompositeOperation
      // = "copy"` (Phase 25-h3) without paying the per-call backing-
      // store snapshot that made "copy" cost ~5-30 ms/room on Pi
      // /output/ and collapsed perf to single-digit fps when many
      // rooms ran solid-color simultaneously.
      //
      // Why it works:
      // - clearRect respects the clip: only pixels inside this room's
      //   polygon are wiped to transparent. Whatever a previously-
      //   drawn solid-color room wrote into the same pixels (overlap
      //   area, sub-pixel polygon overlap, etc.) is removed before we
      //   paint our own colour, so two adjacent rooms with the same
      //   semi-transparent colour no longer alpha-stack to a brighter
      //   tone at their shared edge.
      // - fillRect with default source-over composite then paints the
      //   solid colour onto a freshly-cleared region. Equivalent to
      //   `copy` for the in-clip pixels, with a small AA-edge dimming
      //   instead of an AA-edge halo (perceptually milder than the
      //   brightness bump).
      // - Both ops are GPU primitives — no composite-mode change
      //   means no canvas-state-machine round trip on each call.
      // - Skip the clearRect when the outer composite is "lighter"
      //   (same-room ≥2-anims path, Phase 12-1) — that path is
      //   *intentionally* additive and the clear would defeat it.
      const skipClear = c.globalCompositeOperation === "lighter";
      if (skipClear) {
        // Phase 12-1 additive composite — banding doesn't show in this
        // path (the destination buffer is mostly black; small alpha
        // increments add discrete brightness levels but the human eye
        // doesn't perceive them as bands). Keep the existing fillRect.
        c.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha})`;
        c.fillRect(roomMinX, roomMinY, roomWidth, roomHeight);
      } else {
        // Phase 35 D-03-C1 (Track C, iter2 hotfix h3): replace the
        // 8-bit-per-channel alpha-blend that produced operator-visible
        // Mach-band steps ("Streifen") with per-pixel Bayer-4×4-dithered
        // pixels — but composited via `c.drawImage(canvas, ...)` instead
        // of `c.putImageData(imageData, ...)`. Reason for the iter2
        // change: putImageData IGNORES the canvas clip path (it writes
        // raw pixels to the destination buffer, bypassing the polygon
        // clip the caller sets up via c.clip()). Phase 35 close shipped
        // putImageData and the operator reported solid-color animations
        // flooding the bounding RECTANGLE of the room instead of the
        // room polygon shape. drawImage respects the clip, so the
        // dithered pixels are clipped to the polygon as before.
        //
        // Helper is the IIFE-published window.TT_BEAMER_RUNTIME_EFFECT_DITHER
        // (loaded as ES module before this script in index.html); accessed
        // lazily so the IIFE parse doesn't depend on module load order.
        c.clearRect(roomMinX, roomMinY, roomWidth, roomHeight);
        const dither = window.TT_BEAMER_RUNTIME_EFFECT_DITHER;
        const ditherWidth = Math.max(1, Math.round(roomWidth));
        const ditherHeight = Math.max(1, Math.round(roomHeight));
        const ditherPattern = (dither && typeof dither.getDitheredSolidColorPattern === "function")
          ? dither.getDitheredSolidColorPattern(c, hex)
          : null;
        if (ditherPattern) {
          c.save();
          c.globalAlpha *= alpha;
          c.fillStyle = ditherPattern;
          c.fillRect(
            Math.round(roomMinX),
            Math.round(roomMinY),
            ditherWidth,
            ditherHeight,
          );
          c.restore();
        } else {
          const ditherCanvas = (dither && typeof dither.getDitheredSolidColorCanvas === "function")
            ? dither.getDitheredSolidColorCanvas({ hex, alpha, width: ditherWidth, height: ditherHeight })
            : null;
          if (ditherCanvas) {
            c.drawImage(
              ditherCanvas,
              Math.round(roomMinX),
              Math.round(roomMinY),
              ditherWidth,
              ditherHeight,
            );
          } else {
            // Defensive fallback to the pre-Phase-35 fillRect path so a
            // missing dither module never blanks the room. Logged once
            // so misconfiguration surfaces in the console without
            // spamming the render loop.
            if (!window.__ttbDitherWarned) {
              window.__ttbDitherWarned = true;
              console.warn(
                "[runtime-effect-visuals] Bayer dither canvas helper unavailable — falling back to fillRect (banding may return)",
              );
            }
            c.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha})`;
            c.fillRect(roomMinX, roomMinY, roomWidth, roomHeight);
          }
        }
      }
      return;
    }

    if (type === "heat" || type === "generator-heat") {
      // Phase 58-w3.7w (as "generator-heat"), renamed to "heat" in
      // Phase 58-w3.7x. "generator-heat" is kept as a BACKWARD-COMPAT
      // ALIAS here AND in normalizeRoomCodedAssetRef (runtime-asset-
      // refs.js) so definitions saved before the rename keep
      // rendering — the live-preview path passes the raw assetRef
      // straight into this dispatcher, hence the double type check.
      //
      // Frostpunk generator warmth. One layer, deterministic in
      // `age` (caller pre-scales age by the animation's speed, so the
      // speed slider drives pulse cadence automatically):
      //   1. breathing radial glow from the room centroid (ALWAYS
      //      paints — SSR trap: a frame that paints nothing strobes
      //      black in the encoded stream).
      // (Phase 58-w3.7x: layer 3 — rising ember particles — removed
      // on operator feedback: the "bubbles" broke immersion.
      // Phase 58-w3.8f: layer 2 — wavy heat-shimmer strips — removed
      // on operator feedback: "Entferne diese Streifen die von oben
      // nach unten gehen, die mag ich nicht".)
      // The caller has already clipped the canvas to the room polygon
      // (clipToRoom) — everything below may overdraw the bounding box
      // freely; the clip cuts it to the polygon shape.
      const opacityOption = Number.isFinite(Number(options.opacity)) ? Number(options.opacity) : 1;
      const intensitySafe = Number.isFinite(intensity) ? intensity : 1;
      const overall = Math.max(0, Math.min(1, opacityOption));
      const safeAge = Number.isFinite(age) ? Math.max(0, age) : 0;
      const hex = typeof options.colorHex === "string" && /^#[0-9a-f]{6}$/i.test(options.colorHex)
        ? options.colorHex
        : "#ff7a1a"; // default ember orange
      const r = parseInt(hex.slice(1, 3), 16);
      const g = parseInt(hex.slice(3, 5), 16);
      const b = parseInt(hex.slice(5, 7), 16);
      // Hot core reads brighter than the tint.
      const coreR = Math.round(r + (255 - r) * 0.55);
      const coreG = Math.round(g + (255 - g) * 0.45);
      const coreB = Math.round(b + (255 - b) * 0.30);

      // Layer 1 — radial glow, breathing at ~0.24 Hz (speed-scaled via
      // age). Two incommensurate sines so the pulse breathes instead
      // of ticking like a metronome.
      //
      // Phase 58-w3.8x — optional irregular pulse. When ON, the carrier
      // phase is WARPED by a sum of slow incommensurate sines so the
      // instantaneous breathing period wanders (long, then short, then
      // long) — it reads as random but stays a PURE analytic function of
      // `safeAge`, so dashboard / /output / SSR render identically. The
      // warp constants are fixed (a "seed" shared by all clients), NOT
      // per-instance: two heat rooms look independent purely because
      // their ages differ (exactly like the regular pulse), while a
      // hidden-source room that borrows its SOURCE's age via
      // heatSyncNearestSource evaluates the identical curve and stays in
      // lockstep even when irregular. Default OFF = the regular pulse,
      // byte-identical to before.
      const pulse = options.heatIrregularPulse === true
        ? Math.sin(
            safeAge * Math.PI * 2 * 0.17
            + Math.sin(safeAge * 0.213 + 0.0) * 1.7
            + Math.sin(safeAge * 0.067 + 2.3) * 2.6
            + Math.sin(safeAge * 0.031 + 5.1) * 3.4,
          )
        : Math.sin(safeAge * Math.PI * 2 * 0.24) * 0.72
          + Math.sin(safeAge * Math.PI * 2 * 0.113 + 1.7) * 0.28; // -1..1
      const baseRadius = Math.max(12, Math.hypot(roomWidth, roomHeight) * 0.52);

      // Phase 58-w3.8g — heat-source visibility option. Default ON
      // (undefined → ON: instances saved before the field rode the
      // factory default true anyway).
      if (options.heatShowSource === false) {
        // Source OFF — ambient warm field only: no bright central
        // core, no hot spot. A near-flat fill whose ALPHA breathes
        // with the same pulse curve as the visible-source look, plus
        // a very shallow edge falloff (inner radius starts at 60% so
        // the centre is a uniform plateau — nothing reads as a
        // source). Alpha floor keeps this branch painting SOMETHING
        // every tick (SSR black-strobe trap).
        const ambientAlpha = Math.max(0.02, Math.min(0.6, (0.26 + pulse * 0.13) * intensitySafe * overall));
        const ambient = c.createRadialGradient(
          roomX, roomY, Math.max(2, baseRadius * 0.6),
          roomX, roomY, baseRadius * 1.25,
        );
        ambient.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${ambientAlpha})`);
        ambient.addColorStop(1, `rgba(${r}, ${g}, ${b}, ${ambientAlpha * 0.55})`);
        c.fillStyle = ambient;
        c.fillRect(roomMinX - roomWidth * 0.25, roomMinY - roomHeight * 0.25, roomWidth * 1.5, roomHeight * 1.5);
        return;
      }

      const glowRadius = baseRadius * (1 + pulse * 0.15);
      // Alpha floor keeps this branch painting SOMETHING every tick
      // even at extreme knob values (SSR black-strobe trap).
      const glowAlpha = Math.max(0.02, Math.min(0.85, (0.36 + pulse * 0.12) * intensitySafe * overall));
      const gradient = c.createRadialGradient(
        roomX, roomY, Math.max(2, glowRadius * 0.05),
        roomX, roomY, glowRadius,
      );
      gradient.addColorStop(0, `rgba(${coreR}, ${coreG}, ${coreB}, ${Math.min(0.9, glowAlpha * 1.45)})`);
      gradient.addColorStop(0.14, `rgba(${coreR}, ${coreG}, ${coreB}, ${glowAlpha})`);
      gradient.addColorStop(0.32, `rgba(${r}, ${g}, ${b}, ${glowAlpha * 0.62})`);
      gradient.addColorStop(0.7, `rgba(${r}, ${g}, ${b}, ${glowAlpha * 0.22})`);
      gradient.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      c.fillStyle = gradient;
      c.fillRect(roomMinX - roomWidth * 0.25, roomMinY - roomHeight * 0.25, roomWidth * 1.5, roomHeight * 1.5);
      return;
    }

    if (type === "snow") {
      // Phase 58-w3.9m — coded snow: a decode-free replacement for the
      // snow.mp4 / snowstorm.mp4 clips (which hitch on the Pi because the
      // big mp4 stalls the decoder). A seeded particle field: every
      // flake's position is a PURE function of (safeAge, index, seeded
      // hash) — no per-frame Math.random — so dashboard, /output and the
      // SSR encoder render byte-identically (determinism trap) and the
      // branch ALWAYS paints something (SSR black-strobe trap).
      //
      // The caller has already clipped the canvas to the region polygon
      // (room polygon / inside-ship / outside), so we may overdraw the
      // bounding box freely; the clip cuts flakes to the region shape.
      //
      // Controls (operator spec 2026-06-08): "Dichte" (snowDensity, flake
      // count), "Geschwindigkeit" (snowSpeed, swirl/drift rate) and "Sturm"
      // (snowStorm, bool). Calm approximates snow.mp4: small white-ish dots
      // that drift mostly downward but WANDER/swirl (no rigid straight fall).
      // Storm matches snowstorm.mp4: denser, faster, multi-directional
      // turbulence — gusts whose direction rotates + motion-streaked flakes
      // pointing every which way (operator 2026-06-27: not one fall
      // direction, "wirbeln wild durch die Gegend"). See the swirl model
      // (w3.9n) below for how drift + gust + per-flake Lissajous combine.
      const opacityOption = Number.isFinite(Number(options.opacity)) ? Number(options.opacity) : 1;
      const overall = Math.max(0, Math.min(1, opacityOption));
      const intensitySafe = Number.isFinite(intensity) ? intensity : 1;
      const safeAge = Number.isFinite(age) ? Math.max(0, age) : 0;
      const densityFactor = Number(options.densityFactor) || 1;
      const storm = options.snowStorm === true;
      const densityKnob = Math.max(0, Math.min(1,
        (Number.isFinite(Number(options.snowDensity)) ? Number(options.snowDensity) : 55) / 100));
      const speedKnob = Math.max(0, Math.min(1,
        (Number.isFinite(Number(options.snowSpeed)) ? Number(options.snowSpeed) : 50) / 100));
      // Phase 58-w3.9s: mean flake size knob (0–100, default 50). Maps to a
      // size multiplier where 50 → 1.0; scales BOTH the mean and the per-
      // flake variance, so the whole field grows/shrinks around its mean.
      const sizeKnob = Math.max(0, Math.min(100,
        Number.isFinite(Number(options.snowFlakeSize)) ? Number(options.snowFlakeSize) : 50));
      const sizeMul = sizeKnob / 50;

      // Region bounds (bounding box of the clipped polygon).
      const regX = roomMinX;
      const regY = roomMinY;
      const regW = Math.max(1, roomWidth);
      const regH = Math.max(1, roomHeight);
      const unit = Math.min(regW, regH); // size reference, region-relative

      // Flake count. Calm default (~55 %) lands near the snow.mp4 density;
      // storm roughly doubles it. Capped by the non-critical density scale
      // (Pi / low-power throttle) so a dense storm never tanks fps.
      const stormCountMul = storm ? 2.3 : 1; // denser, overwhelming (menacing)
      // Calm default (~55 %) lands near snow.mp4's fine, dense flurry.
      const rawCount = 230 * (0.2 + densityKnob * 1.55) * stormCountMul
        * densityFactor * visualCaps.nonCriticalDensityScale;
      const count = Math.max(0, Math.min(1400, Math.round(rawCount)));

      // Snow motion model. All positions are PURE functions of (safeAge,
      // index, seed) — deterministic (dashboard == /output == SSR), always
      // painting (no black-strobe). The two modes differ fundamentally:
      //
      //   CALM  — gentle near-vertical drift + a slow graceful per-flake
      //           swirl + a soft whole-field sway. Flakes drift mostly down
      //           and wander a little (operator 2026-06-27: "wirbeln" but
      //           not wild). Drawn as a depth-of-field mix of dots + bokeh.
      //   STORM — layered COHERENT wind (w3.9r). Real wind-blown snow is
      //           advected: every flake in a depth layer shares one wind
      //           sheet, so the whole layer moves the SAME way; the wind
      //           surges and turns over time (gusts) but pushes its snow
      //           together. A few layers carry similar-but-different winds
      //           (shear/parallax). See the layerWind precompute below.
      const TAU = Math.PI * 2;
      const tw = safeAge;

      // Whole-field gust: a bounded offset (px) whose direction rotates.
      // The storm has a PREVAILING wind that shifts over time (wind-driven
      // turbulence — not omnidirectional confetti), so the swing is moderate.
      const gustMag = unit * (storm ? 0.18 : 0.05) * (0.5 + speedKnob);
      const gustAng = (Math.PI * 0.5)
        + Math.sin(tw * 0.19) * (storm ? 0.95 : 0.30)
        + Math.sin(tw * 0.43) * (storm ? 0.40 : 0.10);
      const gustPulse = 0.65 + 0.35 * Math.sin(tw * 0.31);
      const gustDirX = Math.cos(gustAng);
      const gustDirY = Math.sin(gustAng);
      const gustX = gustDirX * gustMag * gustPulse;
      const gustY = gustDirY * gustMag * gustPulse;

      const prevComposite = c.globalCompositeOperation;
      // White-ish flakes read best additively on black AND survive the
      // v1.2.43 concurrency lift: set "lighter", restore prevComposite
      // after — if an outer concurrent scope already set "lighter", the
      // restore keeps it lifted (never downgrades a concurrent composite).
      c.globalCompositeOperation = "lighter";

      // Phase 58-w3.9q — soft bokeh blob for OUT-OF-FOCUS flakes. The
      // reference clips (snow_1080 / snowstorm) are full of big, soft, dim
      // foreground flakes thrown out of focus by the camera's depth of
      // field — that size+softness spread is what reads as real snow rather
      // than a flat field of identical dots (operator 2026-06-27: calm "zu
      // sehr nach Punkten"). A radial gradient gives the soft falloff; only
      // the ~15 % OOF flakes use it, so the per-frame gradient count stays
      // modest (Pi budget).
      if (!snowBlobSprite) {
        // Build the soft radial blob ONCE into a 64px offscreen canvas.
        const S = 64;
        const off = (typeof document !== "undefined" && document.createElement)
          ? document.createElement("canvas")
          : null;
        if (off) {
          off.width = S;
          off.height = S;
          const oc = off.getContext("2d");
          const g = oc.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
          g.addColorStop(0, "rgba(238, 244, 255, 1)");
          g.addColorStop(0.45, "rgba(236, 243, 255, 0.4)");
          g.addColorStop(1, "rgba(236, 243, 255, 0)");
          oc.fillStyle = g;
          oc.beginPath();
          oc.arc(S / 2, S / 2, S / 2, 0, TAU);
          oc.fill();
          snowBlobSprite = off;
        }
      }
      // Phase 58-w3.9t — ALLOCATION-FREE drawing: every flake is a cached
      // sprite blit (drawImage) with opacity on c.globalAlpha (a number); no
      // per-flake strings/fills/strokes → no GC churn (which had stalled
      // /output). globalAlpha is reset to 1 after the loop.
      // Phase 58-w3.9w — minimum SOFT footprint. Hard, sub-~2px flakes are
      // high-spatial-frequency points whose tiny per-frame motion falls below
      // the /output VIDEO ENCODER's quantization deadzone, so the encoder
      // leaves them unchanged for several frames — small flakes "stick then
      // jump" on the stream while big ones move fluidly (operator 2026-06-28;
      // dashboard has no encoder, so it's smooth there). Drawing every flake
      // as a SOFT blob (energy spread into low-freq coefficients the encoder
      // tracks smoothly) with a minimum radius keeps small flakes moving.
      // Phase 58-w3.9y — MINIMUM SOFT FOOTPRINT is the real lever for the
      // snow-only /output lag. Offline encoder A/B (libx264 + libvpx-vp9, a
      // faithful flake model) reproduced the operator's size-correlation and
      // proved the cause is SPATIAL quantization: a flake's frame-to-frame
      // motion lives in high-frequency DCT coefficients, and once the
      // encoder's realized QP climbs (≈≥32 — the stream is bandwidth/CPU-
      // limited well below its bitrate cap) those coefficients are zeroed, so
      // a SMALL flake freezes for several frames then jumps while a LARGER
      // flake (energy in low-freq coefficients) stays smooth. It is NOT
      // temporal — the w3.9x micro-orbit (per-frame motion) did NOT help in
      // the repro and is removed. Flooring every flake's drawn radius at ~3 px
      // (≈6 px diameter) moves the smallest flakes out of the dead-zone, so
      // the field streams smoothly even at high QP. ~6 px soft is about as
      // small as a flake can be and still stream cleanly on a quality-limited
      // encoder; going smaller needs more FLOWING bitrate (lower QP), not a
      // render change — see CHANGELOG for the encoder-side levers.
      const minSoftR = Math.max(3.0, unit * 0.004);
      // Blit the cached blob sprite at the flake's size, modulating opacity
      // via globalAlpha (cheap GPU blit vs a per-flake gradient build).
      const softBlob = (x, y, r, a) => {
        if (!snowBlobSprite) return;
        c.globalAlpha = a < 0 ? 0 : (a > 1 ? 1 : a);
        c.drawImage(snowBlobSprite, x - r, y - r, r * 2, r * 2);
      };
      // Phase 58-w3.9w — NEW snowstorm system: soft volumetric bokeh with
      // directional motion-blur. The previous stroked lines were always
      // recognizable as "sticks" and broke immersion (operator 2026-06-28:
      // "fang ganz von vorne an … Fokus auf Immersion"). Every flake is now
      // the cached SOFT radial sprite, drawn ELONGATED along its wind
      // velocity — a feathered, gradient-edged SMEAR (real motion blur), not
      // a hard line. `stretch` grows continuously from 1 (a round soft flake)
      // with speed, so flakes never pop between dot and streak; the smear
      // points along the wind (no vertical sticks); and being soft + low
      // spatial-frequency it also survives the /output video encoder (small
      // hard points were getting quantized → "stick then jump"). Only pays
      // the rotate transform when actually moving (slow → cheap round blit).
      const softStreak = (x, y, r, a, dirX, dirY, stretch) => {
        if (!snowBlobSprite) return;
        c.globalAlpha = a < 0 ? 0 : (a > 1 ? 1 : a);
        if (stretch <= 1.08) {
          c.drawImage(snowBlobSprite, x - r, y - r, r * 2, r * 2);
          return;
        }
        c.save();
        c.translate(x, y);
        c.rotate(Math.atan2(dirY, dirX));
        c.drawImage(snowBlobSprite, -r * stretch, -r, r * 2 * stretch, r * 2);
        c.restore();
      };

      // Phase 58-w3.9r — layered COHERENT wind for the storm. Real wind-blown
      // snow is advected: every flake moves together with the wind, which
      // surges and can turn quickly but pushes the whole field the SAME way
      // (operator 2026-06-28: "windstöße die durch das schnee fährt … der
      // wind kann sich auch schnell drehen beeinflusst aber den schnee in die
      // selbe richtung"). A few depth LAYERS each carry a coherent wind sheet
      // with a similar-but-different mean direction (wind shear → parallax;
      // "verschiedene layer … von verschiedenen aber ähnlichen Richtungen").
      // Each layer's wind = a constant mean + summed oscillating gust
      // components (slow swells + a faster quick-turn term); because those
      // are integrable, the layer's shared DISPLACEMENT is the closed-form
      // integral, so the whole sheet drifts together at no per-flake cost.
      // Amplitudes are moderate so gusts feel natural, not extreme. Fully
      // deterministic (no per-frame random).
      const layerWind = [];
      if (storm) {
        const STORM_LAYERS = 3;
        // Phase 58-w3.9ab — MENACING storm (operator 2026-06-28: should feel
        // "viel bedrohlicher", not a hard breeze). Faster driving wind,
        // stronger/more violent gusts, more horizontal lean — a blizzard, not
        // a flurry. (Bigger/faster/brighter snow is also lower spatial
        // frequency → encoder-friendly, so this does not reintroduce the lag.)
        const vBase = unit * (0.11 + speedKnob * 0.18);
        // Wind model = gravity (down) + a strong GUSTING HORIZONTAL wind
        // (operator 2026-06-28: previous near-vertical mean read as strokes
        // FALLING top→bottom, not wind). Gravity is a modest constant down;
        // the horizontal wind has a prevailing side (baseH, "großteil in eine
        // Richtung") plus big gust oscillations that strengthen/ease it (and
        // occasionally nudge it back). Because the horizontal gusts are large
        // relative to gravity, a gust slants the snow toward HORIZONTAL and a
        // lull lets it fall steeper — so the slant SHIFTS over time = reads as
        // wind. Layers gust out of phase (parallax + cross-wind chaos). All
        // integrable → shared closed-form displacement, no per-flake cost.
        const gravityV = 0.45;           // constant downward (units of vBase)
        const baseH = 0.98;              // strong prevailing driving wind (rightward)
        // [amp, omega] horizontal gusts: slow VIOLENT swell + mid + fast. Big
        // amplitudes → the wind surges hard and the slant sweeps wide.
        const HWIND = [[0.9, 0.12], [0.52, 0.30], [0.3, 0.7]];
        for (let L = 0; L < STORM_LAYERS; L += 1) {
          const layerH = baseH * (0.8 + 0.25 * L); // layers: different wind strength
          let wx = layerH;
          let wy = gravityV;
          let dx = layerH * tw;
          let dy = gravityV * tw;
          for (let k = 0; k < HWIND.length; k += 1) {
            const a = HWIND[k][0];
            const w = HWIND[k][1];
            const ph = L * 1.7 + k * 0.9; // layers gust out of phase
            wx += a * Math.cos(w * tw + ph);
            dx += (a / w) * Math.sin(w * tw + ph);
          }
          // gentle vertical flutter so the fall isn't dead-constant
          wy += 0.14 * Math.cos(tw * 0.5 + L);
          dy += (0.14 / 0.5) * Math.sin(tw * 0.5 + L);
          const speed = Math.hypot(wx, wy) || 1;
          // Intermittent gust PUNCH: a sharply-peaked, per-layer-phased
          // envelope (mostly ~0, brief bursts) that boosts streak length +
          // brightness so a stoß hits visibly harder — bounded, immersive.
          const punch = Math.pow(Math.max(0, Math.sin(tw * 0.26 + L * 2.3)), 5);
          layerWind.push({
            ux: wx / speed,
            uy: wy / speed,
            dx: vBase * dx,
            dy: vBase * dy,
            speedFrac: Math.min(4.0, speed + punch * 2.5), // harder gust bursts
          });
        }
      }

      const fract = (n) => n - Math.floor(n);
      for (let i = 0; i < count; i += 1) {
        // Per-flake seeded hashes — fixed per index, so each flake keeps a
        // stable size / speed / lane / swirl across frames (deterministic).
        const h1 = fract(Math.sin((i + 1) * 12.9898) * 43758.5453); // x lane
        const h2 = fract(Math.sin((i + 1) * 78.2330) * 24634.6345); // y lane
        const h3 = fract(Math.sin((i + 1) * 39.4250) * 51294.1234); // size
        const h4 = fract(Math.sin((i + 1) * 93.9890) * 19349.7654); // speed var
        const h5 = fract(Math.sin((i + 1) * 27.1719) * 33285.9128); // swirl/dir A
        const h6 = fract(Math.sin((i + 1) * 57.7777) * 71234.5544); // swirl/dir B
        const h7 = fract(Math.sin((i + 1) * 15.1234) * 61237.2199); // focus (DOF)

        // Depth-of-field per flake (w3.9q). ~15 % are OUT-OF-FOCUS: big,
        // soft, dim foreground bokeh. The rest are sharp-ish, with a wide
        // size + brightness spread (square the size hash to bias small).
        const sizeHash = h3 * h3;
        const oof = h7 < (storm ? 0.2 : 0.16); // storm: more soft foreground haze (depth/immersion)
        let size;
        let alphaBase;
        if (oof) {
          // Base sizes reduced (operator 2026-06-28: flakes too big) then
          // scaled by the mean-size knob; the variance term scales too.
          size = unit * (0.0040 + h3 * (storm ? 0.0070 : 0.0100)) * sizeMul;
          alphaBase = 0.12 + h2 * 0.15;
        } else {
          size = Math.max(0.6, unit * (0.0009 + sizeHash * (storm ? 0.0034 : 0.0040)) * sizeMul);
          // Phase 58-w3.9aa — brighter dim flakes. At the encoder's realized
          // QP (~26 on the operator's OpenH264 path) a flake's motion residual
          // = contrast × motion × size; the DIMMEST flakes have the smallest
          // residual, so they're the ones the encoder quantizes — they freeze
          // just before they fade out / leave (operator 2026-06-28). For the
          // encoder's SPATIAL quantization (unlike the workers' temporal
          // grid) contrast DOES help, so the minimum in-focus brightness is
          // lifted (0.26→0.42) to keep even the dimmest flakes' motion above
          // the quantizer. Brighter elements also survive additive beamer
          // projection better. The size floor (minSoftR) covers the size term.
          alphaBase = 0.42 + h2 * 0.42;
        }

        // ---- position ----
        let px;
        let py;
        let windUX = 0;
        let windUY = 0;
        let windSpeedFrac = 0;
        if (storm) {
          // Advect with the flake's depth LAYER wind sheet: the whole layer
          // shares one displacement (coherent — all its snow moves the same
          // way), plus small independent per-flake turbulence so the sheet
          // isn't a rigid grid. Layer chosen by the focus hash so depth,
          // softness and wind-layer correlate (nearer = own wind).
          const lw = layerWind[h7 < 0.34 ? 0 : (h7 < 0.67 ? 1 : 2)] || layerWind[0];
          // Single low-frequency oscillator per axis (was two) — cheaper and
          // smoother (slower wander reads less "steppy" at stream fps).
          const turbX = Math.sin(tw * 0.5 + i * 1.7) * unit * 0.032;
          const turbY = Math.cos(tw * 0.45 + i * 1.3) * unit * 0.032;
          let fx = (h1 * regW + lw.dx + turbX) % regW;
          if (fx < 0) fx += regW;
          let fy = (h2 * regH + lw.dy + turbY) % regH;
          if (fy < 0) fy += regH;
          px = regX + fx;
          py = regY + fy;
          windUX = lw.ux;
          windUY = lw.uy;
          windSpeedFrac = lw.speedFrac;
        } else {
          // Calm: gentle near-vertical drift + slow graceful swirl + a soft
          // whole-field sway (gustX/gustY). Unchanged from w3.9q.
          const baseAng = (Math.PI * 0.5) + (h5 - 0.5) * 0.8;
          const baseSpeed = unit * (0.05 + speedKnob * 0.11) * (0.6 + h4 * 0.85);
          const sp = 0.6 * (0.55 + speedKnob * 0.9);
          const fA = (0.40 + h5 * 0.85) * sp;
          const fB = (0.60 + h6 * 1.05) * sp;
          const ampX = regW * 0.10 * (0.5 + h3 * 0.9);
          const ampY = regH * 0.11 * (0.5 + h4 * 0.9);
          const swirlX = Math.sin(tw * fA + i * 1.7) * ampX
            + Math.sin(tw * fB * 0.6 + i * 0.7) * ampX * 0.5;
          const swirlY = Math.cos(tw * fB + i * 0.9) * ampY
            + Math.sin(tw * fA * 0.7 + i * 1.3) * ampY * 0.5;
          let fx = (h1 * regW + Math.cos(baseAng) * baseSpeed * safeAge + gustX + swirlX) % regW;
          if (fx < 0) fx += regW;
          let fy = (h2 * regH + Math.sin(baseAng) * baseSpeed * safeAge + gustY + swirlY) % regH;
          if (fy < 0) fy += regH;
          px = regX + fx;
          py = regY + fy;
        }

        // Wind gusts brighten the snow they carry → the field reads denser
        // when a stoß blows through (windSpeedFrac peaks across the layer).
        const alpha = Math.max(0.14, Math.min(0.96,
          alphaBase * overall * intensitySafe * (storm ? (0.72 + windSpeedFrac * 0.6) : 1)));

        if (oof) {
          // Out-of-focus bokeh — soft blob in BOTH modes; never streaks.
          softBlob(px, py, Math.max(minSoftR, size), alpha * 0.95);
        } else if (storm) {
          // Velocity direction = layer wind rotated by a fixed per-flake
          // offset (chaos around the prevailing wind; static → no flicker).
          const angOff = (h5 - 0.5) * 1.15 + Math.sin(tw * 0.3 + i * 1.3) * 0.16;
          const co = Math.cos(angOff);
          const so = Math.sin(angOff);
          const ux = windUX * co - windUY * so;
          const uy = windUX * so + windUY * co;
          // Soft motion-blur: a feathered bokeh elongated along the wind by a
          // continuous, speed-driven stretch (gusts smear it longer, lulls
          // round it off). No hard line; points along the wind, not vertical.
          const flakeSpeed = windSpeedFrac * (0.35 + h4 * 1.15);
          // Mostly ROUND flakes (operator 2026-06-28: should read as snow-
          // FLAKES like calm snow, not streaks). The motion-blur stretch is
          // kept small so flakes stay flake-like; only the fastest gust
          // flakes get a mild elongation. The menace comes from density +
          // speed + gusts + brightness, NOT from long streaks.
          const stretch = 1 + Math.min(1.5, flakeSpeed * (0.22 + speedKnob * 0.28));
          const r = Math.max(minSoftR, size * 1.1);
          softStreak(px, py, r, alpha, ux, uy, stretch);
        } else {
          // Calm flake: a SOFT, low-frequency blob with the minimum footprint
          // so even small flakes move smoothly through the /output encoder
          // (see minSoftR above). Cached sprite → cheap.
          softBlob(px, py, Math.max(minSoftR, size * 1.25), alpha);
        }
      }

      c.globalAlpha = 1;
      c.globalCompositeOperation = prevComposite;
      return;
    }

    if (type === "city-workers" || type === "city-workers-lit") {
      // Phase 58-w3.7y — sparse top-down inhabitants animating the
      // Frostpunk crater city. Dark, slow, occasional: tiny near-black
      // silhouettes (shoulders ellipse + head dot + soft shadow) that
      // trudge between seeded anchor points, pause to "work", and fade
      // out again. w3.8c adds seeded per-figure appearance variants:
      // muted coat tints, stocky/slim builds, hood vs cap heads,
      // stoops, carried fire lanterns and sled/bundle loads — all
      // fixed per (room × figure), see getWorkerScene. Knobs:
      // intensity = inhabitant count, speed = pace (caller pre-scales
      // age), opacity standard, colorHex = lantern flame tint. Caller
      // has clipped to the room polygon already.
      //
      // w3.8e shipped "city-workers-lit" as a separate registry key;
      // w3.8i merges both variants into ONE configurable effect. The
      // render style now comes from options.workerStyle ("dark" |
      // "lit", per-definition "Darstellung" select). "city-workers-lit"
      // remains a BACKWARD-COMPAT ALIAS (runtime-asset-refs maps it to
      // city-workers; the normalizer derives workerStyle "lit" from
      // the raw ref) — the type check below stays as a last-resort for
      // un-normalized callers (e.g. the editor live preview passes the
      // raw assetRef straight in, old snapshot instances carry no
      // workerStyle field).
      const style = options.workerStyle === "lit"
        || (options.workerStyle !== "dark" && type === "city-workers-lit")
        ? WORKER_STYLE_LIT
        : WORKER_STYLE_DARK;
      const opacityOption = Number.isFinite(Number(options.opacity)) ? Number(options.opacity) : 1;
      const intensitySafe = Number.isFinite(intensity) ? intensity : 1;
      const overall = Math.max(0, Math.min(1, opacityOption));
      const safeAge = Number.isFinite(age) ? Math.max(0, age) : 0;
      const hex = typeof options.colorHex === "string" && /^#[0-9a-f]{6}$/i.test(options.colorHex)
        ? options.colorHex
        : "#c98a4b"; // default muted lantern ember
      const lr = parseInt(hex.slice(1, 3), 16);
      const lg = parseInt(hex.slice(3, 5), 16);
      const lb = parseInt(hex.slice(5, 7), 16);

      // Guaranteed ambient base layer — SSR trap: with every figure
      // off-stage this branch would otherwise paint NOTHING for many
      // seconds and the encoded stream strobes black. An ultra-faint
      // cold vignette always paints; the slow breath keeps the canvas
      // state changing for Win32 tab-capture damage tracking too.
      const baseBreath = (Math.sin(safeAge * 0.31) + 1) / 2; // 0..1, ~20 s period
      const baseAlpha = Math.max(0.02, (0.030 + baseBreath * 0.012) * overall);
      const vignetteRadius = Math.max(12, Math.hypot(roomWidth, roomHeight) * 0.58);
      const vignette = c.createRadialGradient(
        roomX, roomY, Math.max(2, vignetteRadius * 0.25),
        roomX, roomY, vignetteRadius,
      );
      vignette.addColorStop(0, "rgba(10, 16, 28, 0)");
      vignette.addColorStop(1, `rgba(10, 16, 28, ${baseAlpha})`);
      c.fillStyle = vignette;
      c.fillRect(roomMinX - roomWidth * 0.25, roomMinY - roomHeight * 0.25, roomWidth * 1.5, roomHeight * 1.5);

      // Per-room scene (w3.7z): seeded from the room id shared by all
      // clients via the board catalog (room.id; cluster pads pass a
      // synthetic id, the editor live-preview falls back to a stable
      // default — both still deterministic). w3.8i: the seeding-
      // relevant options (group frequency, lantern share) parametrize
      // the scene; defaults reproduce the historical look exactly.
      const workerRoomKey = String(room?.id ?? options.roomId ?? "preview");
      const scene = getWorkerScene(workerRoomKey, {
        groups: options.workerGroups,
        lanternShare: options.workerLanternShare,
        // Phase 58-w3.8w "Mitte aussparen": part of the seed (anchor
        // radii), so it joins the scene cache key inside getWorkerScene.
        centerExclusion: options.workerCenterExclusion === true,
        centerExclusionRadius: options.workerCenterExclusionRadius,
        // Phase 58-w3.9b: zone centre offset + visible-ring toggle — also
        // seed inputs, so they join the scene cache key.
        exclusionOffsetX: options.workerExclusionOffsetX,
        exclusionOffsetY: options.workerExclusionOffsetY,
        exclusionRingVisible: options.workerExclusionRingVisible !== false,
      });
      // Inhabitant count — sparse by design. w3.8i semantics
      // ("Anzahl Bewohner" option, DECOUPLED from intensity):
      //   - options.workerCount set → that's the room's base
      //     population; the per-room countScale (×0.75..1.3) still
      //     applies so rooms keep individual densities.
      //   - unset (pre-merge instances restored from old snapshots) →
      //     legacy intensity-derived base 4.5 × intensity, identical
      //     to the historical look. The definition normalizer migrates
      //     stored definitions to an explicit workerCount, so this
      //     path only serves old in-flight instances.
      // Phase 58-w3.8h: the adaptive visualCaps.nonCriticalDensityScale
      // is deliberately NOT applied any more — it flips with the
      // per-frame pressureLevel and every flip popped the top-index
      // figure in/out at full alpha (operator's "verschwinden
      // plötzlich" report; see the presence-envelope block comment).
      // ≤ WORKER_MAX tiny ellipse fills are negligible render cost,
      // and a deterministic count keeps all clients pixel-identical
      // under load.
      const workerCountOpt = Number(options.workerCount);
      const baseCount = Number.isFinite(workerCountOpt) && workerCountOpt > 0
        ? workerCountOpt
        : 4.5 * intensitySafe;
      const figureCount = Math.max(1, Math.min(
        WORKER_MAX,
        Math.round(baseCount * scene.countScale),
      ));
      // Figure length relative to the polygon with absolute clamps —
      // workers must stay SMALL against the building art on the tiles.
      // Phase 58-w3.8s: the "Größe der Bewohner" multiplier (0.5–2.0,
      // default 1.0) scales the whole figure AND its derived trail/load
      // geometry (everything downstream reads baseFigLen). Applied AFTER
      // the historical art-fit clamp so the 1.0 default stays
      // byte-identical; values outside the 2–7px band are intentional
      // (the operator may want figures larger/smaller than the default).
      const workerSizeOpt = Number(options.workerSize);
      const workerSizeMul = Number.isFinite(workerSizeOpt) && workerSizeOpt > 0
        ? Math.max(0.5, Math.min(2, workerSizeOpt))
        : 1;
      const baseFigLen = Math.max(2, Math.min(7, roomWidth * 0.025)) * workerSizeMul;
      // Phase 58-w3.8w "Helligkeit der Kleidung": coat-luminance
      // multiplier (0.3–2.0, default 1.0 = unchanged). Scales the coat
      // fills in BOTH styles (most visible in "Beleuchtet"); the head dot
      // and lantern are NOT scaled (the head/lantern balance is owned by
      // the w3.8w rebalance + the lantern glow), so the figure keeps its
      // "person carrying a light" reading at any clothing brightness.
      const clothingMulOpt = Number(options.workerClothingBrightness);
      const clothingMul = Number.isFinite(clothingMulOpt) && clothingMulOpt > 0
        ? Math.max(0.3, Math.min(2, clothingMulOpt))
        : 1;
      // Phase 58-w3.9l "Gehbewegung" (walk-sway): ONE knob scaling the
      // whole gait swing — lateral meander + body bob + heading wobble —
      // expressed as a percentage of the original (v1.2.32-era) amplitude.
      // 0 % ⇒ near-straight walk, 100 % ⇒ today's amplitude, 150 % ⇒ a bit
      // more. The operator reported the walk "schwingt zu viel" → the
      // omitted/legacy default maps to 55 % (NOT byte-identical to the old
      // look): every existing definition renders calmer, and the value is
      // fully dialable. The micro-orbit (below) scales with the SAME knob
      // but floors at WORKER_ANTIQ_MIN_PX so the anti-stutter fix holds.
      const swayOpt = Number(options.workerSwayAmount);
      const swayMul = Number.isFinite(swayOpt)
        ? Math.max(0, Math.min(1.5, swayOpt / 100))
        : 0.55;
      const halfW = roomWidth * 0.5;
      const halfH = roomHeight * 0.5;
      const prevComposite = c.globalCompositeOperation;

      // Trampled-snow trails (w3.8a) — drawn BEFORE the figures so the
      // silhouettes walk ON the trail, never under it. Deterministic
      // re-evaluation of past positions; see the block comment at
      // getWorkerTrailSamples. Subtlety contract: low-alpha cool dark
      // strokes (round caps/joins blend samples into a worn path);
      // repeated traversals of the same anchor route stack naturally
      // into "established" paths. Prominence scales mildly with the
      // opacity knob only (sqrt). w3.8i: the "Spuren im Schnee"
      // checkbox (workerTrails, default ON — undefined rides the
      // historical look) skips the whole trail pass when OFF.
      if (overall > 0.02 && options.workerTrails !== false) {
        // Phase 58-w3.8w/w3.9b "Spuren-Intensität" (0..300, default 100 =
        // historical peak): scales the trail's pre-fade alpha. 100 ⇒
        // ×1.0 (byte-identical); 300 ⇒ ×3 (much more prominent). Composes
        // multiplicatively with the existing opacity-driven sqrt
        // prominence. "Spuren im Schnee" OFF still skips the whole pass
        // (guard above). The per-stroke alpha is clamped below
        // (WORKER_TRAIL_ALPHA_CEIL) so 300% reads as strongly trampled
        // snow, never a blown-out white band.
        const trailIntensityOpt = Number(options.workerTrailIntensity);
        const trailIntensityMul = Number.isFinite(trailIntensityOpt)
          ? Math.max(0, Math.min(300, trailIntensityOpt)) / 100
          : 1;
        const trailProminence = Math.sqrt(overall) * trailIntensityMul;

        // Offscreen max-merge buffer (w3.9e) — overlapping strokes from
        // different figures (or a single figure's repeated cycles) must
        // NOT compound. We size the buffer to the room bbox (+ a pad for
        // the widest track) and stroke OPAQUE GREYSCALE there with
        // 'lighten' so overlaps take the MAX per-segment alpha; one CPU
        // pass below converts luminance→alpha + re-tints. If the offscreen
        // env is unavailable (non-browser unit env) we fall back to the
        // historical direct source-over stroking onto the main canvas.
        const trailPad = Math.ceil(baseFigLen * 3) + 6;
        const bx0 = Math.floor(roomMinX - trailPad);
        const by0 = Math.floor(roomMinY - trailPad);
        const usedW = Math.max(1, Math.ceil(roomWidth + trailPad * 2));
        const usedH = Math.max(1, Math.ceil(roomHeight + trailPad * 2));
        const tc = getWorkerTrailBuffer(usedW, usedH);
        const useBuf = !!tc;
        const tg = useBuf ? tc : c;
        const prevCap = tg.lineCap;
        const prevJoin = tg.lineJoin;
        let bufPrevComposite = null;
        if (useBuf) {
          tc.setTransform(1, 0, 0, 1, 0, 0);
          tc.clearRect(0, 0, usedW, usedH);
          bufPrevComposite = tc.globalCompositeOperation;
          tc.globalCompositeOperation = "lighten"; // overlaps → MAX, not sum
          tc.setTransform(1, 0, 0, 1, -bx0, -by0); // draw in main-canvas coords
        }
        // Butt caps on purpose: round caps double-stamp at every band
        // boundary (path flushes) and beaded the trail with dark dots;
        // round JOINS still keep the in-path corners soft.
        tg.lineCap = "butt";
        tg.lineJoin = "round";
        for (let i = 0; i < figureCount; i += 1) {
          const fig = scene.figures[i];
          const samples = getWorkerTrailSamples(fig, i, swayMul);
          const segCount = samples.length - 1;
          const cd = fig.cycleDur;
          // ≈ shoulder span of this figure (slightly wider) so the
          // track reads as stamped by exactly this silhouette. Group
          // members' per-anchor scatter keeps their tracks offset —
          // a loosely braided band along shared group legs. w3.8c:
          // span follows the seeded build width, and sled-pullers
          // stamp a slightly wider drag track (same size gate as the
          // sled geometry so trail and visual stay consistent).
          const figLenT = baseFigLen * fig.sizeJitter;
          const sledTrack = fig.hasSled && figLenT >= WORKER_SLED_MIN_PX ? 1.3 : 1;
          const trailW = Math.max(1.6, figLenT * (fig.buildWidth ?? 1) * 1.45 * sledTrack);
          const strokeBand = (bandIdx) => {
            if (bandIdx < 0) return;
            // Single low-alpha stroke per band: at these alphas the
            // AA edge already reads soft; a second "halo" stroke
            // doubled the rasterization cost and beaded the path.
            const a = Math.min(
              WORKER_TRAIL_ALPHA_CEIL,
              style.trailAlpha * ((bandIdx + 0.5) / WORKER_TRAIL_BANDS) * trailProminence,
            );
            tg.lineWidth = trailW;
            if (useBuf) {
              // Carry the per-segment alpha in luminance; 'lighten' keeps
              // the MAX across overlaps. The single composite below turns
              // luminance back into alpha and applies style.trailRGB.
              const g = Math.max(0, Math.min(255, Math.round(a * 255)));
              tg.strokeStyle = `rgb(${g}, ${g}, ${g})`;
            } else {
              tg.strokeStyle = `rgba(${style.trailRGB}, ${a.toFixed(4)})`;
            }
            tg.stroke();
          };
          // Cycle indices whose active stretch can intersect the
          // trailing fade window [safeAge - FADE, safeAge].
          const nMax = Math.floor(safeAge / cd + fig.phase);
          const nMin = Math.max(0, Math.floor((safeAge - WORKER_TRAIL_FADE_SEC) / cd + fig.phase));
          for (let n = nMin; n <= nMax; n += 1) {
            const cycleStart = (n - fig.phase) * cd; // wall-time of t = 0
            let band = -1;
            for (let j = 0; j < segCount; j += 1) {
              const s0 = samples[j];
              const s1 = samples[j + 1];
              const doneAt = cycleStart + s1.t * cd; // figure finished this segment
              // Only fully-traversed segments (the figure itself caps
              // the live end), only segments that happened (≥ 0), only
              // within the fade window, only while visibly present
              // (fade ramps gate off-stage / fading figures).
              if (doneAt > safeAge || doneAt < 0) { strokeBand(band); band = -1; continue; }
              const elapsed = safeAge - (cycleStart + s0.t * cd);
              const fadeMul = Math.min(s0.fade, s1.fade);
              if (elapsed >= WORKER_TRAIL_FADE_SEC || fadeMul <= 0.05) {
                strokeBand(band);
                band = -1;
                continue;
              }
              const life = 1 - elapsed / WORKER_TRAIL_FADE_SEC;       // 1 fresh → 0 old
              const v = life * life * (3 - 2 * life) * fadeMul;       // smoothstep fade-out
              const b = Math.min(WORKER_TRAIL_BANDS - 1, Math.floor(v * WORKER_TRAIL_BANDS));
              if (b !== band) {
                strokeBand(band);
                band = b;
                tg.beginPath();
                tg.moveTo(roomX + s0.px * halfW, roomY + s0.py * halfH);
              }
              tg.lineTo(roomX + s1.px * halfW, roomY + s1.py * halfH);
            }
            strokeBand(band);
          }
        }
        tg.lineCap = prevCap;
        tg.lineJoin = prevJoin;
        if (useBuf) {
          // Convert the greyscale max-merge buffer (luminance = max
          // per-pixel trail alpha) into a tinted trail layer (RGB =
          // style.trailRGB, A = max alpha), then blit ONCE onto the main
          // canvas with the inherited composite (room clip + w3.43 lift
          // both honoured). Overlaps now read as a SINGLE worn pass.
          tc.setTransform(1, 0, 0, 1, 0, 0);
          tc.globalCompositeOperation = bufPrevComposite;
          const img = tc.getImageData(0, 0, usedW, usedH);
          const d = img.data;
          const parts = style.trailRGB.split(",");
          const tr = Math.max(0, Math.min(255, parseInt(parts[0], 10) || 0));
          const tgc = Math.max(0, Math.min(255, parseInt(parts[1], 10) || 0));
          const tb = Math.max(0, Math.min(255, parseInt(parts[2], 10) || 0));
          for (let p = 0; p < d.length; p += 4) {
            const lum = d[p];        // max(alpha*255) across overlapping strokes
            const cov = d[p + 3];    // rasterizer coverage (AA fringe softness)
            if (lum === 0 || cov === 0) { d[p + 3] = 0; continue; }
            // (lum/255) = max alpha; × (cov/255) preserves the soft AA edge.
            d[p] = tr;
            d[p + 1] = tgc;
            d[p + 2] = tb;
            d[p + 3] = Math.round((lum * cov) / 255);
          }
          tc.putImageData(img, 0, 0);
          c.drawImage(_workerTrailBuf, 0, 0, usedW, usedH, bx0, by0, usedW, usedH);
        }
      }

      // ---- drawn exclusion ring (Phase 58-w3.9c) ---------------------
      // Operator UAT: the "ring" used to be only an emergent trampled-trail
      // concentration on the boundary — invisible with trails off / on a
      // fresh trigger. This draws an ACTUAL ring primitive at the true
      // exclusion circle, visible IMMEDIATELY (no trail accumulation),
      // identically on dashboard / /output / SSR (pure age-independent
      // geometry; only the opacity envelope `overall` modulates it).
      //
      // Shows ONLY when the zone exists (workerCenterExclusion ON →
      // scene.excludeR > 0) AND "Ring anzeigen" is ON (default ON;
      // undefined rides the default). It follows the zone radius and the
      // X/Y offset exactly (same px mapping as the snap geometry: the
      // unit-disc circle maps to an ellipse on non-square tiles, so we draw
      // in a y-scaled space to stay faithful).
      //
      // Style (beamer-black rule — non-pure-black tones read on the black
      // /output background; light elements survive additive layering): a
      // soft-edged faint COOL worn-snow glow (frostpunk palette) under a
      // dim defining stroke, both via 'lighter' so they read on black AND
      // lift the board art without a hard garish edge. Composite restored
      // after. Drawn AFTER the trails / BEFORE the figures so the workers
      // walk over the boundary, never under it.
      if (scene.excludeR > 0 && options.workerExclusionRingVisible !== false && overall > 0.02) {
        const zoneR = scene.excludeR;
        const zx = roomX + (scene.exclusionOffX ?? 0) * halfW;
        const zy = roomY + (scene.exclusionOffY ?? 0) * halfH;
        const rx = zoneR * halfW;        // px radius along X (= the circle in scaled space)
        const ry = zoneR * halfH;        // px radius along Y
        if (rx > 0.5 && ry > 0.5) {
          c.save();
          c.globalCompositeOperation = "lighter";
          c.translate(zx, zy);
          c.scale(1, ry / rx);           // work in a circular space of radius rx
          // Soft worn-snow glow annulus centred ON the boundary radius.
          const maxGlow = rx * 1.22;
          const glowA = Math.min(0.32, 0.22 * overall);
          const grad = c.createRadialGradient(0, 0, 0, 0, 0, maxGlow);
          grad.addColorStop(0, "rgba(170, 192, 220, 0)");
          grad.addColorStop(0.66, "rgba(170, 192, 220, 0)");
          grad.addColorStop(rx / maxGlow, `rgba(176, 198, 224, ${glowA.toFixed(3)})`);
          grad.addColorStop(1, "rgba(176, 198, 224, 0)");
          c.fillStyle = grad;
          c.beginPath();
          c.arc(0, 0, maxGlow, 0, Math.PI * 2);
          c.fill();
          // Dim defining stroke right on the boundary — reads as an
          // intentional worn edge, not a halo. Kept low so it never garish.
          c.lineWidth = Math.max(0.8, rx * 0.035);
          c.strokeStyle = `rgba(198, 216, 238, ${Math.min(0.30, 0.20 * overall).toFixed(3)})`;
          c.beginPath();
          c.arc(0, 0, rx, 0, Math.PI * 2);
          c.stroke();
          c.restore();
          c.globalCompositeOperation = prevComposite;
        }
      }

      // Figure pass (w3.8h): iterate ALL slots, not just the active
      // count — a slot whose target dropped to 0 (count change, age
      // reset, off-stage) may still hold a draining presence envelope
      // and must keep rendering its fading ghost until it settles.
      const envNowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      // Envelope identity stays (room × slot) — deliberately WITHOUT
      // the option values, so an options change (count, style, …)
      // crossfades through the slew clamp instead of popping.
      const envRoomKey = workerRoomKey;
      for (let i = 0; i < WORKER_MAX; i += 1) {
        const fig = scene.figures[i];
        const t = (safeAge / fig.cycleDur + fig.phase) % 1;
        const pose = i < figureCount ? workerPoseAt(fig, t, safeAge, i, swayMul) : null;
        const target = pose ? 0.82 * pose.fade * overall : 0;
        // ---- presence envelope: final-stage alpha slew clamp -------
        const envKey = `${envRoomKey}::${i}`;
        let envAlpha = target;
        if (target <= 0.005 && !WORKER_PRESENCE_ENVELOPES.has(envKey)) {
          // Settled-invisible slot without state — nothing to do, and
          // no envelope is allocated for the (common) idle case.
          continue;
        }
        const env = getWorkerPresenceEnvelope(envKey, envNowMs);
        const dtSec = Math.min(0.5, Math.max(0, (envNowMs - env.atMs) / 1000));
        env.atMs = envNowMs;
        const maxStep = WORKER_PRESENCE_RATE * dtSec;
        env.alpha += Math.max(-maxStep, Math.min(maxStep, target - env.alpha));
        envAlpha = Math.max(0, Math.min(1, env.alpha));
        if (pose) {
          // Remember the live pose so a future discontinuity can fade
          // the ghost out exactly where the figure last stood.
          env.px = pose.px;
          env.py = pose.py;
          env.heading = pose.heading;
        }
        if (envAlpha <= 0.01) {
          if (target <= 0.005) WORKER_PRESENCE_ENVELOPES.delete(envKey); // settled
          continue;
        }
        // Ghost pose: target vanished but the envelope still drains —
        // a static stance at the last known position (no walk bob, no
        // work strike), alpha falling at the slew rate.
        const drawPose = pose ?? {
          px: env.px, py: env.py, heading: env.heading,
          fade: 0, walking: false, workPulse: 0,
        };
        const figLen = baseFigLen * fig.sizeJitter;
        const alpha = envAlpha;
        // w3.8e: the lit style raises BODY-paint coverage slightly so
        // the small figures stay solid against the additive Snow
        // inside-animation; the lantern keeps the shared alpha (it is
        // light-based and composes correctly already). For the dark
        // style bodyAlpha === alpha exactly — identical paint strings.
        const bodyAlpha = style.lit ? Math.min(1, alpha * 1.15) : alpha;

        let x = roomX + drawPose.px * halfW;
        let y = roomY + drawPose.py * halfH;
        let heading = drawPose.heading;
        let paceCur = 0; // current stride pace — lantern swing reads it below
        if (drawPose.walking) {
          // Walk shuffle (humanized, w3.7z): along-axis stride pulse +
          // perpendicular body bob at half the step rate, both scaled
          // by the CURRENT pace from the warped progress — the bob
          // swells mid-stride and settles as the figure eases into a
          // stop or hesitates, so starts/stops read as weight shifts
          // instead of a vehicle braking. Constant step frequency
          // (amplitude carries the pace cue) keeps the oscillators
          // free of phase drift — fully deterministic in `age`.
          const pace = Math.max(0, Math.min(1.8, Number.isFinite(drawPose.pace) ? drawPose.pace : 1));
          paceCur = pace;
          const stepPhase = safeAge * fig.stepFreq + i * 2.3;
          // w3.8b: smaller amplitudes — the heavy ~1.2-1.6 steps/s
          // cadence carries the effort cue, not big lurches.
          const along = Math.sin(stepPhase) * figLen * (0.03 + 0.05 * pace);
          x += Math.cos(heading) * along;
          y += Math.sin(heading) * along;
          // Body bob at the full step cadence (was half-rate): each
          // heavy step lifts the body once, small amplitude. w3.9l: scaled
          // by the "Gehbewegung" knob (swayMul) together with the meander
          // and the wobble so one slider calms the whole gait swing.
          const bob = Math.sin(stepPhase + fig.gaitSeed) * figLen * (0.02 + 0.035 * pace) * swayMul;
          x += -Math.sin(heading) * bob;
          y += Math.cos(heading) * bob;
          // Heading wobble halved in w3.8b (0.10 → 0.05) and again in
          // w3.8d (→ 0.025, ≈ 1.4°) — with the near-straight w3.8d
          // meander the body should barely visibly correct course. w3.9l:
          // also scaled by swayMul (→ 0 at sway 0, the body holds course).
          heading += Math.sin(stepPhase * 0.5 + fig.gaitSeed + 0.8) * 0.025 * (0.4 + 0.6 * pace) * swayMul;
          // Sub-pixel anti-quantization micro-orbit (w3.8y): a constant-
          // speed circle (no velocity zero-crossing) that keeps the
          // figure's per-frame motion above the pixel-grid quantization
          // floor so slow trudgers stop stuttering on /output. Averages
          // to zero → net trudge + dashboard/SSR determinism preserved.
          // Pace-scaled ramp eases it in/out with the stride.
          // w3.9l: the micro-orbit scales DOWN with the walk-sway knob
          // (it's a tiny circular motion the operator may perceive as part
          // of the swinging), but never below WORKER_ANTIQ_MIN_PX — or the
          // base radius if that is already sub-pixel — so the v1.2.48
          // per-frame anti-stutter motion survives at sway 0. Proportional
          // scale (× min(1, swayMul)) then floored: deterministic, pace-
          // independent floor.
          const antiQBase = figLen * WORKER_ANTIQ_RADIUS * Math.min(1, pace * 1.5);
          const antiQFloor = Math.min(antiQBase, WORKER_ANTIQ_MIN_PX);
          const antiQ = Math.max(antiQBase * Math.min(1, swayMul), antiQFloor);
          const antiQPhase = safeAge * WORKER_ANTIQ_OMEGA + fig.gaitSeed;
          x += Math.cos(antiQPhase) * antiQ;
          y += Math.sin(antiQPhase) * antiQ;
        } else {
          // Working: lean rhythmically along the facing axis (strike /
          // shovel motion) — subtle, the figure stays put.
          x += Math.cos(heading) * drawPose.workPulse * figLen * 0.14;
          y += Math.sin(heading) * drawPose.workPulse * figLen * 0.14;
          heading += Math.sin(safeAge * 0.23 + i * 0.9) * 0.18; // slow stance sway
        }

        // Per-figure build scales (w3.8c): bL stretches the silhouette
        // along the walking axis (local +x), bW the shoulder span.
        const bL = fig.buildLen ?? 1;
        const bW = fig.buildWidth ?? 1;
        // Per-style coat resolution (w3.8e): the dark style keeps the
        // seeded string verbatim (pixel-identity contract); the lit
        // style maps the SAME seeded index into its lifted palette
        // with precomputed internal-contrast shades.
        const coatBaseStr = fig.coatRGB ?? WORKER_DARK_INK.coatFallback;
        // Phase 58-w3.8w: clothing-brightness scales the coat-derived
        // fills (coat / hood / highlight / underside) — NOT the head dot
        // or lantern. mul===1 returns the seed strings verbatim, so the
        // default render is byte-identical.
        const coatStr = scaleRGBString(coatBaseStr, clothingMul);
        const litCoatBase = style.lit
          ? (style.coats[fig.coatIdx ?? 0] ?? style.coats[0])
          : null;
        const litCoat = style.lit
          ? {
            coat: scaleRGBString(litCoatBase.coat, clothingMul),
            under: scaleRGBString(litCoatBase.under, clothingMul),
            highlight: scaleRGBString(litCoatBase.highlight, clothingMul),
            hood: scaleRGBString(litCoatBase.hood, clothingMul),
            // Head-area inks are NOT clothing — keep them at the seed
            // value so the w3.8w head rebalance is independent of the
            // clothing slider.
            hoodOpening: litCoatBase.hoodOpening,
            cap: litCoatBase.cap,
          }
          : null;
        c.save();
        c.translate(x, y);
        c.rotate(heading);
        // Sled (w3.8c, size-gated): a small dark runner box dragged
        // behind on a short tow line; it lags into the curve with a
        // slow half-step sway. Drawn FIRST so the figure overlaps the
        // rope where they meet. (w3.8e lit: same geometry, lifted
        // tones — the box sits slightly darker than the coats.)
        if (fig.hasSled && figLen >= WORKER_SLED_MIN_PX) {
          const drag = Math.sin(safeAge * fig.stepFreq * 0.5 + fig.gaitSeed) * figLen * 0.05;
          c.strokeStyle = style.lit
            ? `rgba(${style.sledRopeRGB}, ${(bodyAlpha * 0.55).toFixed(3)})`
            : `rgba(${WORKER_DARK_INK.sledRope}, ${(bodyAlpha * 0.55).toFixed(3)})`;
          c.lineWidth = Math.max(0.4, figLen * 0.05);
          c.beginPath();
          c.moveTo(-figLen * 0.30 * bL, 0);
          c.lineTo(-figLen * 0.78, drag);
          c.stroke();
          c.fillStyle = style.lit
            ? `rgba(${style.sledBoxRGB}, ${(bodyAlpha * 0.92).toFixed(3)})`
            : `rgba(${WORKER_DARK_INK.sledBox}, ${(bodyAlpha * 0.92).toFixed(3)})`;
          c.fillRect(-figLen * 1.46, drag - figLen * 0.24, figLen * 0.68, figLen * 0.48);
        }
        // Faint soft shadow, slightly offset — sells "seen from above".
        // (w3.8e lit: pure black is zero light on the beamer, so the
        // shadow becomes a darker-than-coat underside on the same
        // ellipse — a soft penumbra that separates figure from trail.)
        c.fillStyle = style.lit
          ? `rgba(${litCoat.under}, ${(bodyAlpha * 0.5).toFixed(3)})`
          : `rgba(0, 0, 0, ${(bodyAlpha * 0.35).toFixed(3)})`;
        c.beginPath();
        c.ellipse(figLen * 0.06, figLen * 0.22, figLen * 0.62 * bL, figLen * 0.40 * bW, 0, 0, Math.PI * 2);
        c.fill();
        // Shoulders — the COAT: dark muted per-figure tint (w3.8c),
        // wider across the walking axis than along it (top-down
        // torso); build scales make stocky vs slim silhouettes.
        c.fillStyle = style.lit
          ? `rgba(${litCoat.coat}, ${bodyAlpha.toFixed(3)})`
          : `rgba(${coatStr}, ${bodyAlpha.toFixed(3)})`;
        c.beginPath();
        c.ellipse(0, 0, figLen * 0.34 * bL, figLen * 0.52 * bW, 0, 0, Math.PI * 2);
        c.fill();
        // Lit-only internal contrast: a cold top-light catching the
        // shoulders. The highlight ellipse is offset toward SCREEN-top
        // regardless of heading (counter-rotated into local coords),
        // so every figure reads lit from the same cold sky.
        if (style.lit) {
          const hlOff = figLen * 0.13;
          c.fillStyle = `rgba(${litCoat.highlight}, ${(bodyAlpha * 0.70).toFixed(3)})`;
          c.beginPath();
          c.ellipse(
            -Math.sin(heading) * hlOff,
            -Math.cos(heading) * hlOff,
            figLen * 0.24 * bL,
            figLen * 0.38 * bW,
            0, 0, Math.PI * 2,
          );
          c.fill();
        }
        // Head (w3.8c variants): hood = larger coat-coloured blob
        // merged back into the shoulders; cap = smaller darker dot
        // further forward. A seeded stoop pulls the head toward the
        // torso — hunched against the cold. (w3.8e lit: the head sits
        // a touch LIGHTER than the coat so the figure reads head-first
        // on black; the hood opening stays darker but above black.)
        const headFwd = figLen * ((fig.hood ? 0.17 : 0.23) - (fig.stoop ?? 0) * 0.10) * bL;
        if (fig.hood) {
          // Phase 58-w3.8w: lit hood head no longer painted ABOVE coat
          // alpha (was ×1.06) — the head must not be the brightest part.
          // Dark style keeps ×1.06 (byte-identical contract).
          c.fillStyle = style.lit
            ? `rgba(${litCoat.hood}, ${Math.min(1, bodyAlpha * 1.0).toFixed(3)})`
            : `rgba(${coatStr}, ${Math.min(1, bodyAlpha * 1.06).toFixed(3)})`;
          c.beginPath();
          c.arc(headFwd, 0, figLen * 0.29, 0, Math.PI * 2);
          c.fill();
          // dark hood-opening crescent keeps the blob readable as a head
          c.fillStyle = style.lit
            ? `rgba(${litCoat.hoodOpening}, ${Math.min(1, bodyAlpha * 0.9).toFixed(3)})`
            : `rgba(${WORKER_DARK_INK.hoodOpening}, ${Math.min(1, bodyAlpha * 0.9).toFixed(3)})`;
          c.beginPath();
          c.arc(headFwd + figLen * 0.10, 0, figLen * 0.13, 0, Math.PI * 2);
          c.fill();
        } else {
          // Phase 58-w3.8w: lit bare-head dot dimmed (×0.95, was ×1.1)
          // AND its colour brought to coat-range (see WORKER_LIT_COATS.cap)
          // so it no longer reads as a near-white hotspot. Dark style
          // keeps ×1.1 (byte-identical contract).
          c.fillStyle = style.lit
            ? `rgba(${litCoat.cap}, ${Math.min(1, bodyAlpha * 0.95).toFixed(3)})`
            : `rgba(${WORKER_DARK_INK.cap}, ${Math.min(1, bodyAlpha * 1.1).toFixed(3)})`;
          c.beginPath();
          c.arc(headFwd, 0, figLen * 0.19, 0, Math.PI * 2);
          c.fill();
        }
        // Bundle (w3.8c, size-gated): a small dark pack hugged on one
        // shoulder — barely more than a lump, as it should be.
        if (fig.hasBundle && figLen >= WORKER_BUNDLE_MIN_PX) {
          c.fillStyle = style.lit
            ? `rgba(${style.bundleRGB}, ${(bodyAlpha * 0.9).toFixed(3)})`
            : `rgba(${WORKER_DARK_INK.bundle}, ${(bodyAlpha * 0.9).toFixed(3)})`;
          c.beginPath();
          c.ellipse(-figLen * 0.10, fig.lanternSide * figLen * 0.26 * bW, figLen * 0.22, figLen * 0.18, 0, 0, Math.PI * 2);
          c.fill();
        }
        // Carried old fire lantern (w3.8c — was a static accent dot).
        // Held at arm's length on the seeded hand side, it swings
        // fore-aft with the stride (half the step cadence — one
        // pendulum per stride pair) and settles to a faint sway while
        // working. Warm halo 2.2-2.8× the figure on 'lighter' (restore
        // the caller's composite afterwards — it may already be
        // 'lighter' via the room concurrency lift, never downgrade),
        // plus a slow two-sine organic flicker (~1.9 + 3.3 s period
        // mix, range ≈0.48..1.0) — breathing firelight, never strobe.
        if (fig.hasLantern) {
          c.globalCompositeOperation = "lighter";
          const stepPhase = safeAge * fig.stepFreq + i * 2.3;
          const swingAmp = drawPose.walking ? (0.08 + 0.07 * paceCur) : 0.03;
          const swing = Math.sin(stepPhase * 0.5 + fig.lanternSwingPhase) * figLen * swingAmp;
          const lanternX = figLen * 0.05 * bL + swing;
          const lanternY = fig.lanternSide * figLen * (0.42 + 0.16 * bW)
            + Math.sin(stepPhase * 0.5 + fig.lanternSwingPhase + 1.2) * figLen * swingAmp * 0.4;
          const flicker = 0.74
            + 0.15 * Math.sin(safeAge * 1.9 + (fig.flickerPhase ?? 0))
            + 0.11 * Math.sin(safeAge * 3.3 + (fig.flickerPhase ?? 0) * 1.8 + 1.1);
          // Halo alphas tuned on the live Frostpunk board: additive
          // light saturates to invisible over bright snow, so the
          // halo mostly reads where it crosses the figure, trails and
          // dark board art — these values stay subtle there without
          // overpowering the scene.
          // Phase 58-w3.8w: in the LIT (beamer) style the lantern is
          // boosted so a carrier reads as "a person carrying a light" —
          // the warm glow + flame core are now the BRIGHTEST element on
          // the figure (the head was simultaneously dimmed). Additive
          // 'lighter' compositing means these higher alphas bloom on
          // black exactly where the projector needs them. The DARK style
          // keeps the historical alphas (0.30 / 0.13 / 0.78 and a
          // ×0.16 core) byte-for-byte — A/B contract.
          const glowCoreA = style.lit ? 0.46 : 0.30;
          const glowMidA = style.lit ? 0.22 : 0.13;
          const flameA = style.lit ? 0.95 : 0.78;
          const flameCoreR = style.lit ? 0.20 : 0.16;
          const glowR = figLen * (fig.glowScale ?? 2.4);
          const glow = c.createRadialGradient(lanternX, lanternY, 0.2, lanternX, lanternY, glowR);
          glow.addColorStop(0, `rgba(${lr}, ${lg}, ${lb}, ${(alpha * glowCoreA * flicker).toFixed(3)})`);
          glow.addColorStop(0.4, `rgba(${lr}, ${lg}, ${lb}, ${(alpha * glowMidA * flicker).toFixed(3)})`);
          glow.addColorStop(1, `rgba(${lr}, ${lg}, ${lb}, 0)`);
          c.fillStyle = glow;
          c.beginPath();
          c.arc(lanternX, lanternY, glowR, 0, Math.PI * 2);
          c.fill();
          // flame core — tiny warm dot, lifted slightly toward white-hot
          c.fillStyle = `rgba(${Math.min(255, lr + 40)}, ${Math.min(255, lg + 24)}, ${lb}, ${(alpha * flameA * flicker).toFixed(3)})`;
          c.beginPath();
          c.arc(lanternX, lanternY, Math.max(0.5, figLen * flameCoreR), 0, Math.PI * 2);
          c.fill();
          c.globalCompositeOperation = prevComposite;
        }
        c.restore();
      }
      c.globalCompositeOperation = prevComposite;
      return;
    }

    if (type === "special-scanning") {
      const densityFactor = Number(options.densityFactor) || 1;
      const rings = Math.max(3, Math.round(7 * intensity * densityFactor * visualCaps.nonCriticalDensityScale));
      const maxRadius = Math.max(roomWidth, roomHeight) * 0.72;
      for (let i = 0; i < rings; i += 1) {
        const progress = ((age * 0.9 + i / rings) % 1);
        const radius = Math.max(6, progress * maxRadius);
        const alpha = (1 - progress) * 0.38 * intensity;
        c.strokeStyle = `rgba(178, 230, 255, ${alpha})`;
        c.lineWidth = Math.max(1.5, roomWidth * 0.01);
        c.beginPath();
        c.arc(roomX, roomY, radius, 0, Math.PI * 2);
        c.stroke();
      }
      const streaks = Math.max(6, Math.round(14 * visualCaps.nonCriticalDensityScale));
      for (let i = 0; i < streaks; i += 1) {
        const angle = (Math.PI * 2 * i) / streaks + age * 1.2;
        const inner = Math.max(10, Math.min(roomWidth, roomHeight) * 0.1);
        const outer = maxRadius * (0.8 + Math.sin(age * 2 + i) * 0.1);
        c.strokeStyle = `rgba(212, 245, 255, ${(0.12 + ((i % 3) * 0.04)) * intensity})`;
        c.lineWidth = Math.max(1, roomWidth * 0.006);
        c.beginPath();
        c.moveTo(roomX + Math.cos(angle) * inner, roomY + Math.sin(angle) * inner);
        c.lineTo(roomX + Math.cos(angle) * outer, roomY + Math.sin(angle) * outer);
        c.stroke();
      }
      return;
    }
  }

  // Run `fn` with this module's
  // canvas + canvas-context temporarily redirected to the caller's
  // preview canvas. drawEffectVisual renders to `ctx.canvas`, so
  // swapping here lets the animation editor's preview column reuse
  // the exact same coded-effect draw code as the main stage without
  // duplicating logic. Runs synchronously; restores in a finally
  // block so a thrown draw won't leak the preview canvas into the
  // main stage's render loop.
  function withPreviewCanvas(previewCanvas, fn) {
    if (!ctx || !previewCanvas || typeof fn !== "function") return;
    const origCanvas = ctx.canvas;
    const origCanvasCtx = ctx.canvasCtx;
    const previewCtx = previewCanvas.getContext("2d");
    ctx.canvas = previewCanvas;
    ctx.canvasCtx = previewCtx;
    try {
      fn();
    } finally {
      ctx.canvas = origCanvas;
      ctx.canvasCtx = origCanvasCtx;
    }
  }

  window.TT_BEAMER_RUNTIME_EFFECT_VISUALS = {
    init,
    drawEffectVisual,
    warmHyperspace,
    warmShipBreakup,
    computeHullFlickerGate,
    isHullFlickerLampOff,
    computePowerOutageGate,
    isPowerOutageLampOff,
    withPreviewCanvas,
    // w3.7z verification hook: deterministic per-room scene + pose
    // sampling for diag scripts (per-room variety / trajectory
    // evidence). w3.8h adds the live presence-envelope map so the
    // alpha-slew guarantee is directly observable. Render path never
    // reads this.
    __cityWorkersDiag: {
      getWorkerScene,
      workerPoseAt,
      getWorkerTrailSamples,
      presenceEnvelopes: WORKER_PRESENCE_ENVELOPES,
    },
  };
})();
