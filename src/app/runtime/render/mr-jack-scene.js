// Draws the Mr. Jack scene on the dashboard and the projector: gaslight glow,
// the beam of Watson's lantern, fumes and flies over open manholes, police cordons, footprints on reachable cells,
// a cartoon brawl where stopping means arresting the character already there, a
// runner on each open exit within reach, and rings telling who is seen or innocent.
// Coordinates are board image units, so hexagons stay regular.

import {
  BOARD_SIZE,
  CELLS,
  CHARACTERS,
  DIRECTIONS,
  EXITS,
  getCharacter,
  getIlluminatedCells,
  getLanternCells,
  getReachableCells,
  getReachableExits,
  getWitnessReport,
  MANHOLES,
  MR_JACK_BOARD_ID,
  restoreState,
} from "../../lib/domain/mr-jack.js";

const GLOW_RADIUS = 250;
const FUME_RADIUS = 60;
const FLIES_PER_MANHOLE = 5;
const FOOTPRINT_RADIUS = 56;
const POLICE_GLOW_RADIUS = 100;
const POLICE_FLASH_MS = 1400;
const ESCAPE_MS = 1500;
const RING_RADIUS = 60;
const RING_STYLES = {
  seen: { color: "#fff3cf", dash: [] },
  unseen: { color: "#6f8dff", dash: [16, 15] },
  innocent: { color: "#4ade80", dash: [] },
};

const glowSprites = new Map();
let glowSize = "";
let beam = { key: "" };
let fumeSprite = null;
let footprintSprite = null;
let policeGlowSprite = null;
let reachableCache = { key: "", cells: [], exits: [] };

function centerOf(id) {
  const [x, y] = CELLS.get(id).center;
  return [x * BOARD_SIZE.width, y * BOARD_SIZE.height];
}

function traceCell(c, id) {
  CELLS.get(id).polygon.forEach(([x, y], index) => {
    const point = [x * BOARD_SIZE.width, y * BOARD_SIZE.height];
    if (index === 0) c.moveTo(...point);
    else c.lineTo(...point);
  });
  c.closePath();
}

function createSprite(radius, paint, scaleX = 1, scaleY = 1) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(radius * 2 * scaleX);
  canvas.height = Math.ceil(radius * 2 * scaleY);
  const c = canvas.getContext("2d");
  c.scale(scaleX, scaleY);
  c.translate(radius, radius);
  paint(c);
  return canvas;
}

function radialFill(c, radius, stops) {
  const gradient = c.createRadialGradient(0, 0, 0, 0, 0, radius);
  for (const [offset, color] of stops) gradient.addColorStop(offset, color);
  c.fillStyle = gradient;
  c.fillRect(-radius, -radius, radius * 2, radius * 2);
}

// The lamp and the streets it lights, with soft edges. Rendered once per lamp, at
// the canvas resolution: these are large, and copying them unscaled is much faster.
function getGlowSprite(id, scaleX, scaleY) {
  const size = `${scaleX}x${scaleY}`;
  if (size !== glowSize) {
    glowSprites.clear();
    glowSize = size;
  }
  if (!glowSprites.has(id)) {
    glowSprites.set(id, createSprite(GLOW_RADIUS, c => {
      const [x, y] = centerOf(id);
      c.save();
      c.translate(-x, -y);
      c.filter = "blur(9px)";
      c.fillStyle = "#fff";
      c.beginPath();
      for (const cell of [id, ...getIlluminatedCells(id)]) traceCell(c, cell);
      c.fill();
      c.restore();
      c.globalCompositeOperation = "source-in";
      radialFill(c, GLOW_RADIUS, [
        [0, "rgba(255, 246, 214, 1)"],
        [0.12, "rgba(255, 226, 150, 0.85)"],
        [0.35, "rgba(255, 196, 96, 0.5)"],
        [0.7, "rgba(255, 178, 74, 0.3)"],
        [1, "rgba(255, 160, 56, 0.12)"],
      ]);
    }, scaleX, scaleY));
  }
  return glowSprites.get(id);
}

function drawGaslight(c, id, now, scaleX, scaleY) {
  const [x, y] = centerOf(id);
  const phase = x + y;
  c.save();
  c.globalCompositeOperation = "lighter";
  c.globalAlpha = 0.9 + 0.06 * Math.sin(now / 430 + phase) + 0.04 * Math.sin(now / 97 + phase * 2);
  c.drawImage(
    getGlowSprite(id, scaleX, scaleY),
    Math.round((x - GLOW_RADIUS) * scaleX),
    Math.round((y - GLOW_RADIUS) * scaleY),
  );
  c.restore();
}

// Like the gaslights, the beam is rendered once per aim, at the canvas resolution.
function getBeam({ positions, lantern }, scaleX, scaleY) {
  const key = [positions.watson, lantern, scaleX, scaleY].join();
  if (beam.key === key) return beam;
  const cells = getLanternCells({ positions, lantern });
  const [x, y] = centerOf(positions.watson);
  const { vector: [dx, dy] } = DIRECTIONS.find(item => item.id === lantern);
  const reach = cells.length + 0.5;
  const endX = x + dx * reach;
  const endY = y + dy * reach;
  const margin = 110;
  const left = Math.min(x, endX) - margin;
  const top = Math.min(y, endY) - margin;
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil((Math.abs(endX - x) + margin * 2) * scaleX);
  canvas.height = Math.ceil((Math.abs(endY - y) + margin * 2) * scaleY);
  const c = canvas.getContext("2d");
  c.scale(scaleX, scaleY);
  c.translate(-left, -top);

  if (cells.length) {
    // Every lit cell gets a wash, so the last one reads as clearly as the first.
    c.filter = "blur(9px)";
    c.fillStyle = "rgba(255, 224, 150, 0.3)";
    c.beginPath();
    for (const cell of cells) traceCell(c, cell);
    c.fill();

    const length = Math.hypot(dx, dy);
    const [sideX, sideY] = [-dy / length, dx / length];
    const corner = (steps, side) => [x + dx * steps + sideX * side, y + dy * steps + sideY * side];
    const gradient = c.createLinearGradient(...corner(0.4, 0), ...corner(reach, 0));
    gradient.addColorStop(0, "rgba(255, 250, 225, 0.95)");
    gradient.addColorStop(0.3, "rgba(255, 236, 175, 0.6)");
    gradient.addColorStop(1, "rgba(255, 224, 150, 0.35)");
    c.fillStyle = gradient;
    c.beginPath();
    for (const point of [corner(0.4, -9), corner(reach, -58), corner(reach, 58), corner(0.4, 9)]) c.lineTo(...point);
    c.fill();
    c.filter = "none";
  }

  // The lantern itself, on Watson's front edge: shows the aim even when blocked.
  c.translate(x + dx * 0.4, y + dy * 0.4);
  radialFill(c, 34, [
    [0, "rgba(255, 252, 235, 1)"],
    [0.3, "rgba(255, 226, 150, 0.9)"],
    [1, "rgba(255, 190, 90, 0)"],
  ]);
  beam = { key, canvas, left, top };
  return beam;
}

function drawLantern(c, state, now, scaleX, scaleY) {
  const { canvas, left, top } = getBeam(state, scaleX, scaleY);
  c.save();
  c.globalCompositeOperation = "lighter";
  c.globalAlpha = 0.92 + 0.05 * Math.sin(now / 310) + 0.03 * Math.sin(now / 83);
  c.drawImage(canvas, Math.round(left * scaleX), Math.round(top * scaleY));
  c.restore();
}

function drawFly(c, x, y, heading, wingBeat) {
  c.save();
  c.translate(x, y);
  c.rotate(heading);
  c.fillStyle = "rgba(226, 255, 214, 0.65)";
  for (const side of [-1, 1]) {
    c.beginPath();
    c.ellipse(-1, side * 4.5, 5, 1.2 + 2.2 * wingBeat, side * 0.5, 0, Math.PI * 2);
    c.fill();
  }
  c.fillStyle = "#f3ffd9";
  c.beginPath();
  c.ellipse(0, 0, 5, 2.6, 0, 0, Math.PI * 2);
  c.fill();
  c.restore();
}

function drawOpenManhole(c, id, now) {
  fumeSprite ??= createSprite(FUME_RADIUS, sprite => radialFill(sprite, FUME_RADIUS, [
    [0, "rgba(74, 222, 128, 0.5)"],
    [0.5, "rgba(52, 211, 113, 0.24)"],
    [1, "rgba(34, 197, 94, 0)"],
  ]));
  const [cx, cy] = centerOf(id);
  const seed = cx * 0.37 + cy * 0.73;
  c.save();
  c.beginPath();
  traceCell(c, id);
  c.clip();
  for (let i = 0; i < 4; i++) {
    const t = now / 2600 + seed + i * 1.7;
    const size = FUME_RADIUS * (1.1 + 0.25 * Math.sin(t * 0.9 + i));
    const x = cx + 34 * Math.sin(t + i * 2.1);
    const y = cy + 28 * Math.cos(t * 0.8 + i * 1.3);
    c.globalAlpha = 0.7 + 0.3 * Math.sin(t * 1.3 + i);
    c.drawImage(fumeSprite, x - size, y - size, size * 2, size * 2);
  }
  c.globalAlpha = 1;
  for (let i = 0; i < FLIES_PER_MANHOLE; i++) {
    const position = time => {
      const t = time / 900 + seed + i * 7.3;
      return [
        cx + 40 * Math.sin(t * (0.7 + i * 0.09)) + 14 * Math.sin(t * 2.9 + i),
        cy + 38 * Math.cos(t * (0.8 + i * 0.07)) + 12 * Math.cos(t * 3.3 + i),
      ];
    };
    const [x, y] = position(now);
    const [nextX, nextY] = position(now + 40);
    drawFly(c, x, y, Math.atan2(nextY - y, nextX - x), Math.abs(Math.sin(now / 28 + i)));
  }
  c.restore();
}

// Two soft pulses, then dark: the double flash of a British police lamp.
function policeFlash(now, offset) {
  const t = (now / POLICE_FLASH_MS + offset) % 1;
  const pulse = center => Math.exp(-(((t - center) / 0.055) ** 2));
  return Math.min(1, pulse(0.14) + pulse(0.34));
}

function drawCordon(c, { ends: [[x1, y1], [x2, y2]] }, now) {
  policeGlowSprite ??= createSprite(POLICE_GLOW_RADIUS, sprite => radialFill(sprite, POLICE_GLOW_RADIUS, [
    [0, "rgba(80, 140, 255, 0.9)"],
    [0.45, "rgba(30, 90, 255, 0.45)"],
    [1, "rgba(0, 50, 220, 0)"],
  ]));
  const length = Math.hypot(x2 - x1, y2 - y1);
  const flashes = [policeFlash(now, x1), policeFlash(now, x1 + 0.5)];
  c.save();
  c.translate((x1 + x2) / 2, (y1 + y2) / 2);
  c.rotate(Math.atan2(y2 - y1, x2 - x1));

  // Each lamp washes the whole opening, brighter on its own side.
  c.save();
  c.globalCompositeOperation = "lighter";
  flashes.forEach((flash, index) => {
    const center = (index ? 1 : -1) * length * 0.2;
    c.globalAlpha = 0.12 + 0.88 * flash;
    c.drawImage(policeGlowSprite, center - length * 0.7, -95, length * 1.4, 190);
  });
  c.restore();

  // Barrier plank with the blue and yellow checks of British police cars.
  const columns = Math.round(length / 16);
  const step = length / columns;
  c.fillStyle = "#e5e7eb";
  for (const x of [-0.32, 0.32]) c.fillRect(x * length - 4, -17, 8, 34);
  for (let i = 0; i < columns; i++) {
    for (let row = 0; row < 2; row++) {
      c.fillStyle = (i + row) % 2 ? "#ffe14a" : "#1d4ed8";
      c.fillRect(-length / 2 + i * step, row * 10 - 10, step + 0.5, 10);
    }
  }
  flashes.forEach((flash, index) => {
    c.beginPath();
    c.arc((index ? 1 : -1) * (length / 2 - 4), 0, 13, 0, Math.PI * 2);
    c.globalAlpha = 1;
    c.fillStyle = "#1e40af";
    c.fill();
    c.globalAlpha = flash;
    c.fillStyle = "#bfdbfe";
    c.fill();
  });
  c.restore();
}

// Two soles pointing up, the right one a little ahead.
function getFootprintSprite() {
  footprintSprite ??= createSprite(FOOTPRINT_RADIUS, c => {
    c.fillStyle = "#ffd43b";
    c.shadowColor = "rgba(255, 190, 30, 0.8)";
    c.shadowBlur = 6;
    for (const [side, ahead] of [[-1, 13], [1, -13]]) {
      c.beginPath();
      c.ellipse(side * 15, ahead - 9, 10, 16, side * 0.12, 0, Math.PI * 2);
      c.fill();
      c.beginPath();
      c.ellipse(side * 13.5, ahead + 17, 7, 7.5, 0, 0, Math.PI * 2);
      c.fill();
    }
  });
  return footprintSprite;
}

function drawFootprints(c, { cell, from }) {
  const [x, y] = centerOf(cell);
  const [fromX, fromY] = centerOf(from);
  c.save();
  c.translate(x, y);
  // Someone climbing out of the sewers has no walking direction.
  if (CELLS.get(from).neighbors.includes(cell)) c.rotate(Math.atan2(y - fromY, x - fromX) + Math.PI / 2);
  c.drawImage(getFootprintSprite(), -FOOTPRINT_RADIUS, -FOOTPRINT_RADIUS);
  c.restore();
}

function traceStar(c, x, y, points, outer, inner, rotation) {
  c.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const radius = i % 2 ? inner : outer;
    const angle = rotation + (i * Math.PI) / points;
    c.lineTo(x + radius * Math.cos(angle), y + radius * Math.sin(angle));
  }
  c.closePath();
}

// A fist or a boot, pointing right, with its sleeve hidden in the dust.
function drawLimb(c, isFist, color) {
  c.fillStyle = color;
  c.fillRect(20, -8, 30, 16);
  c.strokeRect(20, -8, 30, 16);
  c.fillStyle = isFist ? "#ffcf9e" : "#a8653a";
  c.beginPath();
  if (isFist) c.roundRect(46, -13, 25, 26, 9);
  else c.roundRect(46, -11, 17, 34, 7);
  c.fill();
  c.stroke();
  if (!isFist) return;
  c.beginPath();
  for (const y of [-5, 2, 9]) {
    c.moveTo(60, y);
    c.lineTo(69, y);
  }
  c.stroke();
}

function drawBrawl(c, { cell, occupiedBy }, attackerColor, now) {
  const [x, y] = centerOf(cell);
  const time = now / 280 + x * 0.137 + y * 0.071; // each brawl keeps its own rhythm
  const beat = Math.floor(time);
  const punch = Math.sin((time % 1) * Math.PI);
  const defenderColor = getCharacter(occupiedBy).color;
  c.save();
  c.translate(x, y);
  c.lineJoin = "round";
  c.lineWidth = 3;
  c.strokeStyle = "#3b2a1a";

  c.fillStyle = beat % 2 ? "#ff5a36" : "#ffb020";
  traceStar(c, 0, 0, 11, 76 + 8 * punch, 54, beat * 0.9);
  c.fill();

  for (let i = 0; i < 4; i++) {
    c.save();
    c.rotate(beat * 2.4 + i * 1.65);
    c.translate(-14 + 16 * punch, 0);
    drawLimb(c, (beat + i) % 3 !== 0, i % 2 ? attackerColor : defenderColor);
    c.restore();
  }

  // Dark discs first, then pale ones: only the outer outline remains visible.
  const puffs = Array.from({ length: 9 }, (_, i) => {
    const angle = (i * Math.PI * 2) / 9 + now / 900;
    const distance = 32 + 5 * Math.sin(now / 90 + i * 2.3);
    return [distance * Math.cos(angle), distance * Math.sin(angle), 20 + 4 * Math.sin(now / 120 + i * 1.7)];
  });
  puffs.push([0, 0, 34]);
  for (const [color, extra] of [["#3b2a1a", 3], ["#f3e6cf", 0]]) {
    c.fillStyle = color;
    c.beginPath();
    for (const [px, py, radius] of puffs) {
      c.moveTo(px + radius + extra, py);
      c.arc(px, py, radius + extra, 0, Math.PI * 2);
    }
    c.fill();
  }
  c.strokeStyle = "#b89f7a";
  for (let i = 0; i < 3; i++) {
    const angle = now / 260 + i * 2.1;
    c.beginPath();
    c.arc(17 * Math.cos(angle), 17 * Math.sin(angle), 13, angle, angle + 3.8);
    c.stroke();
  }

  c.strokeStyle = "#3b2a1a";
  c.lineWidth = 2;
  c.fillStyle = "#ffe03a";
  for (let i = 0; i < 4; i++) {
    const angle = -now / 420 + (i * Math.PI) / 2;
    const distance = 60 + 7 * Math.sin(now / 150 + i * 2);
    traceStar(c, distance * Math.cos(angle), distance * Math.sin(angle), 5, 13, 5.5, now / 200 + i);
    c.fill();
    c.stroke();
  }
  c.restore();
}

// A runner facing right, feet at the origin, in top hat and flying cape.
function drawRunner(c, color, stride) {
  const swing = Math.sin(stride);
  c.lineCap = "round";
  c.lineJoin = "round";
  c.translate(0, -3 * Math.abs(Math.cos(stride)));
  // Pale strokes under colored ones outline the figure against black.
  for (const [width, line, fill] of [[17, "#fff7e6", "#fff7e6"], [10, color, color]]) {
    c.strokeStyle = line;
    c.fillStyle = fill;
    c.lineWidth = width;
    c.beginPath();
    for (const side of [1, -1]) {
      const leg = side * swing;
      c.moveTo(0, -34);
      c.lineTo(15 * leg + 5, -19);
      c.lineTo(24 * leg - (leg < 0 ? 8 : 0), leg < 0 ? -9 : -2);
      c.moveTo(4, -58);
      c.lineTo(-14 * leg + 4, -46);
      c.lineTo(-20 * leg + 14, -52);
    }
    c.moveTo(0, -34);
    c.lineTo(5, -58);
    c.stroke();

    c.lineWidth = width - 8;
    c.beginPath();
    c.moveTo(6, -64);
    c.quadraticCurveTo(-18, -58, -40, -46 + 7 * swing);
    c.lineTo(-34, -30 - 6 * swing);
    c.quadraticCurveTo(-16, -34, -2, -34);
    c.closePath();
    c.fill();
    c.stroke();
  }
  c.lineWidth = 3;
  c.strokeStyle = "#fff7e6";
  c.fillStyle = "#ffcf9e";
  c.beginPath();
  c.arc(11, -72, 10, 0, Math.PI * 2);
  c.fill();
  c.stroke();
  c.fillStyle = "#1e293b";
  c.beginPath();
  c.rect(1, -101, 20, 21);
  c.rect(-6, -82, 34, 5);
  c.stroke();
  c.fill();
}

function drawEscape(c, { cell, ends: [[x1, y1], [x2, y2]] }, color, now) {
  const [fromX, fromY] = centerOf(cell);
  const gateX = (x1 + x2) / 2;
  const gateY = (y1 + y2) / 2;
  const distance = Math.hypot(gateX - fromX, gateY - fromY);
  const [dx, dy] = [(gateX - fromX) / distance, (gateY - fromY) / distance];
  const t = (now / ESCAPE_MS) % 1;
  const travel = -45 + 110 * t; // along the street, 0 on the opening
  const at = offset => [gateX + dx * offset, gateY + dy * offset];

  c.save();
  // Dust kicked up behind, fading where it was raised.
  c.fillStyle = "#e7d8bd";
  for (let i = 1; i <= 5; i++) {
    const age = i / 5;
    const [x, y] = at(Math.max(-55, travel - i * 15));
    c.globalAlpha = 0.7 * (1 - age) * Math.min(1, t * 6) * Math.min(1, (1 - t) * 6);
    c.beginPath();
    c.arc(x, y + 32 - 8 * age, 6 + 9 * age, 0, Math.PI * 2);
    c.fill();
  }
  const [x, y] = at(travel);
  c.globalAlpha = Math.min(1, t * 6, (1 - t) * 4);
  c.translate(x, y + 38);
  c.scale(Math.sign(dx) * 0.85, 0.85);
  drawRunner(c, color, now / 75);
  c.restore();
}

// Open eye, closed eye or check mark, in a badge about 30 units wide.
function drawRingBadge(c, kind, color) {
  c.fillStyle = "#0b1220";
  c.strokeStyle = color;
  c.lineWidth = 3;
  c.beginPath();
  c.arc(0, 0, 17, 0, Math.PI * 2);
  c.fill();
  c.stroke();
  c.beginPath();
  if (kind === "innocent") {
    c.moveTo(-7, 0);
    c.lineTo(-2, 6);
    c.lineTo(8, -6);
  } else if (kind === "seen") {
    c.moveTo(-11, 0);
    c.quadraticCurveTo(0, -12, 11, 0);
    c.quadraticCurveTo(0, 12, -11, 0);
  } else {
    c.moveTo(-10, -2);
    c.quadraticCurveTo(0, 8, 10, -2);
    for (const [x, y, tipX] of [[-6, 2, -8], [0, 4, 0], [6, 2, 8]]) {
      c.moveTo(x, y);
      c.lineTo(tipX, y + 5);
    }
  }
  c.stroke();
  if (kind !== "seen") return;
  c.fillStyle = color;
  c.beginPath();
  c.arc(0, 0, 3.5, 0, Math.PI * 2);
  c.fill();
}

// A ring around the pawn, which hides the middle of its cell.
function drawRing(c, cell, kind, now) {
  const { color, dash } = RING_STYLES[kind];
  const [x, y] = centerOf(cell);
  c.save();
  c.translate(x, y);
  c.lineCap = "round";
  c.strokeStyle = color;
  c.setLineDash(dash);
  c.beginPath();
  c.arc(0, 0, RING_RADIUS, 0, Math.PI * 2);
  if (kind === "seen") {
    c.globalAlpha = 0.25 + 0.15 * Math.sin(now / 420);
    c.lineWidth = 17;
    c.stroke();
  }
  c.globalAlpha = kind === "unseen" ? 0.8 : 1;
  c.lineWidth = 6;
  c.stroke();
  c.setLineDash([]);
  c.globalAlpha = 1;
  // Upper right corner of the hexagon: never in the way of the lantern.
  c.translate(RING_RADIUS * 0.5, -RING_RADIUS * 0.866);
  drawRingBadge(c, kind, color);
  c.restore();
}

// Joins the rings of two neighbors, who see each other.
function drawCompanionLink(c, from, to, now) {
  const [x1, y1] = centerOf(from);
  const [x2, y2] = centerOf(to);
  const margin = RING_RADIUS / Math.hypot(x2 - x1, y2 - y1);
  const at = t => [x1 + (x2 - x1) * t, y1 + (y2 - y1) * t];
  c.save();
  c.lineCap = "round";
  c.strokeStyle = RING_STYLES.seen.color;
  c.beginPath();
  c.moveTo(...at(margin));
  c.lineTo(...at(1 - margin));
  c.globalAlpha = 0.35 + 0.15 * Math.sin(now / 420);
  c.lineWidth = 30;
  c.stroke();
  c.globalAlpha = 1;
  c.lineWidth = 11;
  c.stroke();
  c.restore();
}

function drawWitnesses(c, state, now) {
  const { rings, links, innocents: markInnocents } = state.settings;
  const showSight = rings === "always" || (rings === "call" && state.calling);
  const report = getWitnessReport(state);
  if (showSight && links) {
    for (const { id, companions } of report) {
      for (const other of companions) {
        if (id < other) drawCompanionLink(c, state.positions[id], state.positions[other], now);
      }
    }
  }
  for (const { id, seen } of report) {
    const cell = state.positions[id];
    if (markInnocents && state.innocents.includes(id)) drawRing(c, cell, "innocent", now);
    else if (showSight) drawRing(c, cell, seen ? "seen" : "unseen", now);
  }
}

function drawCharacterName(c, { id, name, color }, state) {
  const [x, y] = centerOf(state.positions[id]);
  c.save();
  c.font = "700 26px system-ui, sans-serif";
  c.textAlign = "center";
  c.textBaseline = "middle";
  const width = c.measureText(name).width + 22;
  c.fillStyle = "rgba(3, 7, 18, 0.85)";
  c.strokeStyle = color;
  c.lineWidth = state.selected === id ? 7 : 3;
  c.beginPath();
  c.roundRect(x - width / 2, y - 21, width, 42, 9);
  c.fill();
  c.stroke();
  c.fillStyle = "#f8fafc";
  c.fillText(name, x, y + 1);
  c.restore();
}

function getReachable(state) {
  if (!state.selected) return { cells: [], exits: [] };
  const key = JSON.stringify([state.selected, state.positions, state.coveredManholes, state.cordons]);
  if (key !== reachableCache.key) {
    const move = { ...state, characterId: state.selected };
    reachableCache = { key, cells: getReachableCells(move), exits: getReachableExits(move) };
  }
  return reachableCache;
}

function draw(c, { boardId, width, height, now, output }) {
  if (boardId !== MR_JACK_BOARD_ID || !width || !height) return;
  const snapshot = window.TT_BEAMER_PLATFORM_OVERLAY?.getSnapshot?.();
  if (snapshot?.boardId !== MR_JACK_BOARD_ID) return;
  const state = restoreState(snapshot.boardState?.mrJack);
  const scaleX = width / BOARD_SIZE.width;
  const scaleY = height / BOARD_SIZE.height;
  for (const id of state.litGaslights) drawGaslight(c, id, now, scaleX, scaleY);
  drawLantern(c, state, now, scaleX, scaleY);
  c.save();
  c.scale(scaleX, scaleY);
  for (const id of MANHOLES) {
    if (!state.coveredManholes.includes(id)) drawOpenManhole(c, id, now);
  }
  for (const exit of EXITS) {
    if (state.cordons.includes(exit.id)) drawCordon(c, exit, now);
  }
  drawWitnesses(c, state, now);
  // During a call for witnesses nobody moves: only who is seen matters.
  const { cells, exits } = state.calling ? { cells: [], exits: [] } : getReachable(state);
  for (const item of cells) {
    if (item.occupiedBy) drawBrawl(c, item, getCharacter(state.selected).color, now);
    else drawFootprints(c, item);
  }
  for (const { exit } of exits) {
    drawEscape(c, EXITS.find(item => item.id === exit), getCharacter(state.selected).color, now);
  }
  // The real pawns are on the table, so names only help on the dashboard.
  if (!output) {
    for (const character of CHARACTERS) drawCharacterName(c, character, state);
  }
  c.restore();
}

window.TT_BEAMER_MR_JACK_SCENE = { draw };
