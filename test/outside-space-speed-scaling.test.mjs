import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadEffectVisualsAtSize(width, height) {
  const rects = [];
  const canvasCtx = {
    globalAlpha: 1,
    fillStyle: "#000",
    fillRect(x, y, rw, rh) {
      rects.push({ x, y, rw, rh, fillStyle: this.fillStyle, alpha: this.globalAlpha });
    },
    save() {},
    restore() {},
  };
  const canvas = { width, height };
  const sandbox = {
    window: {},
    Math,
    Number,
    Array,
    Map,
    Set,
    Object,
    String,
    Boolean,
    JSON,
    console,
  };
  vm.createContext(sandbox);
  const src = readFileSync(new URL("../src/app/runtime/render/runtime-effect-visuals.js", import.meta.url), "utf8");
  vm.runInContext(src, sandbox, { filename: "runtime-effect-visuals.js" });
  const mod = sandbox.window.TT_BEAMER_RUNTIME_EFFECT_VISUALS;
  mod.init({
    state: { boardId: "nemesis-board-b" },
    canvas,
    canvasCtx,
    getRoomLabelPosition: () => ({ x: width / 2, y: height / 2 }),
    getRuntimeVisualCaps: () => ({ outsideStarsPerLayer: 120, nonCriticalDensityScale: 1 }),
    clampOutsideSpeed: v => Math.max(0.1, Math.min(4, Number(v) || 1)),
    flickerNoise: () => 0.5,
  });
  return { mod, rects };
}

test("outside-space starfield moves at identical normalized speed on Dashboard (760px) and /output/ (1920px)", () => {
  const dash = loadEffectVisualsAtSize(760, 506);
  const output = loadEffectVisualsAtSize(1920, 1080);

  const opts = { outsideMode: "immersive", outsideSpeed: 1, outsideDirection: "reverse" };
  dash.mod.drawEffectVisual("outside-space", 3.5, 1, null, null, opts);
  output.mod.drawEffectVisual("outside-space", 3.5, 1, null, null, opts);

  const dashStars = dash.rects.filter(r => r.fillStyle === "#f5f8ff");
  const outStars = output.rects.filter(r => r.fillStyle === "#f5f8ff");
  assert.equal(dashStars.length, outStars.length);
  assert.ok(dashStars.length > 100);

  for (let i = 0; i < dashStars.length; i++) {
    const dashNormX = dashStars[i].x / 760;
    const outNormX = outStars[i].x / 1920;
    assert.ok(
      Math.abs(dashNormX - outNormX) < 1e-4,
      `Star ${i} normalized X mismatch: dash=${dashNormX} vs output=${outNormX}`,
    );
  }

  // Express lanes also stay normalized across resolutions
  const dashLanes = dash.rects.filter(r => r.fillStyle === "#e0e9ff");
  const outLanes = output.rects.filter(r => r.fillStyle === "#e0e9ff");
  assert.equal(dashLanes.length, outLanes.length);
  for (let i = 0; i < dashLanes.length; i++) {
    const dashEndNorm = (dashLanes[i].x + dashLanes[i].rw) / 760;
    const outEndNorm = (outLanes[i].x + outLanes[i].rw) / 1920;
    assert.ok(
      Math.abs(dashEndNorm - outEndNorm) < 1e-4,
      `Lane ${i} normalized X mismatch: dash=${dashEndNorm} vs output=${outEndNorm}`,
    );
  }
});
