// Multi-module AI Settings Hub controller for #ai-settings-page.
// Organizes all AI features cleanly under Settings → AI:
//   1. Nemesis AI Player (existing Xeno AI setup hosted inside #ai-module-panel-xeno)
//   2. Battlemap Video Animator (Local Image-to-Video with Seamless Looping — opt-in, on-demand weights)
//   3. Battlemap Map Editor (Local Style-Preserving Mask Inpainting — opt-in, on-demand weights)

const PREFS_KEY = "tt-beamer.ai-studio.prefs.v1";

const I2V_MODELS = Object.freeze([
  Object.freeze({
    id: "wan22-ti2v-5b",
    name: "Wan 2.2 TI2V-5B (Recommended · Balanced)",
    vram: "12–16 GB VRAM",
    disk: "~10 GB",
    license: "Apache 2.0",
    loopSupport: "Native First-Last-Frame (FLF2V) seamless loops",
    summary: "Fast local open-weight model ideal for consumer GPUs (RTX 3060 12GB / 4070 / 4080). Keeps static battlemap geometry rock-solid while animating water, torches, foliage & mist.",
  }),
  Object.freeze({
    id: "wan21-flf2v-14b-fp8",
    name: "Wan 2.1 / 2.2 FLF2V 14B (FP8 / GGUF · Max Quality)",
    vram: "24 GB VRAM",
    disk: "~16 GB",
    license: "Apache 2.0",
    loopSupport: "Dedicated First-Last-Frame (FLF2V) architecture",
    summary: "Highest visual fidelity and physically continuous seamless loops (Frame 0 → Frame 0) for RTX 3090 / 4090 / 5090.",
  }),
  Object.freeze({
    id: "ltx-video-distilled",
    name: "LTX-Video / LTX-2 Distilled (Fast Draft)",
    vram: "12–24 GB VRAM",
    disk: "~12 GB",
    license: "Open Weights",
    loopSupport: "8-step distilled generation + FFmpeg seamless loop crossfade",
    summary: "Very fast generation speed (~30–60s) when paired with the built-in FFmpeg seamless crossfade script (scripts/loop_video.sh).",
  }),
]);

const INPAINT_MODELS = Object.freeze([
  Object.freeze({
    id: "flux1-fill-dev-fp8",
    name: "FLUX.1 Fill [dev] (FP8 · Recommended for Battlemaps)",
    vram: "12–16 GB VRAM (8 GB w/ CPU offload)",
    disk: "~12 GB",
    license: "FLUX.1 [dev] Non-Commercial",
    summary: "State-of-the-art mask-based inpainting. Unmasked map pixels stay 100% locked while new objects (campfires, craters, ruins, traps) match the exact art style, lighting, and perspective.",
  }),
  Object.freeze({
    id: "qwen-image-edit-fp8",
    name: "Qwen-Image-Edit (FP8 / GGUF · Apache 2.0)",
    vram: "12–16 GB VRAM",
    disk: "~14 GB",
    license: "Apache 2.0",
    summary: "Open-source instruction & mask-assisted editor with strong style consistency and permissive Apache 2.0 license.",
  }),
]);

const LOOP_STRATEGIES = Object.freeze([
  { id: "flf2v-native", label: "Native Seamless Loop (First-Last-Frame AI)" },
  { id: "ffmpeg-crossfade", label: "FFmpeg 50/50 Crossfade (scripts/loop_video.sh)" },
]);

function loadPrefs() {
  const defaults = {
    i2vEnabled: false,
    i2vModel: "wan22-ti2v-5b",
    i2vLoopStrategy: "flf2v-native",
    inpaintEnabled: false,
    inpaintModel: "flux1-fill-dev-fp8",
  };
  try {
    const raw = JSON.parse(window.localStorage?.getItem(PREFS_KEY) || "null");
    if (raw && typeof raw === "object") return { ...defaults, ...raw };
  } catch { /* ignore */ }
  return defaults;
}

function savePrefs(prefs) {
  try { window.localStorage?.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* ignore */ }
}

let prefs = loadPrefs();
let activeModule = "xeno";

function setActiveAiModule(moduleId) {
  const valid = ["xeno", "i2v", "inpaint"].includes(moduleId) ? moduleId : "xeno";
  activeModule = valid;
  const tabBar = document.getElementById("ai-module-tabs");
  if (tabBar) {
    for (const btn of tabBar.querySelectorAll("button[data-ai-module]")) {
      const isSel = btn.dataset.aiModule === valid;
      btn.classList.toggle("active", isSel);
      btn.setAttribute("aria-selected", isSel ? "true" : "false");
    }
  }
  for (const panel of document.querySelectorAll("#ai-settings-page [data-ai-module-panel]")) {
    panel.hidden = panel.dataset.aiModulePanel !== valid;
  }
  if (valid === "i2v") renderI2vPanel();
  if (valid === "inpaint") renderInpaintPanel();
}

function makeModelCard(model, selectedId, onSelect) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = model.id === selectedId ? "ai-model-option is-selected" : "ai-model-option";
  card.dataset.modelId = model.id;

  const head = document.createElement("div");
  head.className = "ai-model-option-head";
  const title = document.createElement("strong");
  title.textContent = model.name;
  const badges = document.createElement("div");
  badges.className = "ai-model-badges";
  for (const txt of [model.vram, model.disk, model.license]) {
    const b = document.createElement("span");
    b.className = "ai-model-badge";
    b.textContent = txt;
    badges.append(b);
  }
  head.append(title, badges);

  const desc = document.createElement("p");
  desc.className = "ai-model-desc";
  desc.textContent = model.summary;

  card.append(head, desc);
  if (model.loopSupport) {
    const loopLine = document.createElement("span");
    loopLine.className = "ai-model-meta";
    loopLine.textContent = `Loop mode: ${model.loopSupport}`;
    card.append(loopLine);
  }
  card.addEventListener("click", () => onSelect(model.id));
  return card;
}

function renderI2vPanel() {
  const host = document.getElementById("ai-module-panel-i2v");
  if (!host) return;
  host.replaceChildren();

  const intro = document.createElement("p");
  intro.className = "ai-page-intro";
  intro.innerHTML = "Animate static Battlemap images into <strong>seamlessly looping videos</strong> locally on your server PC GPU. <strong>No model weights are downloaded automatically</strong> — weights are only fetched when you explicitly enable this module.";

  const grid = document.createElement("div");
  grid.className = "ai-studio-grid";

  // Left Card: Opt-in Switch & Loop Strategy
  const ctrlCard = document.createElement("section");
  ctrlCard.className = "ai-studio-card";
  const h3 = document.createElement("h2");
  h3.textContent = "Battlemap Video Animator (Local I2V)";

  const optInRow = document.createElement("label");
  optInRow.className = "ai-optin-row";
  const chk = document.createElement("input");
  chk.id = "ai-i2v-enable-toggle";
  chk.type = "checkbox";
  chk.checked = Boolean(prefs.i2vEnabled);
  chk.addEventListener("change", () => {
    prefs.i2vEnabled = chk.checked;
    savePrefs(prefs);
    renderI2vPanel();
  });
  const optText = document.createElement("span");
  optText.innerHTML = "<strong>Enable local Battlemap Video Animator</strong><small>Off by default · zero automatic downloads</small>";
  optInRow.append(chk, optText);

  const stratField = document.createElement("label");
  stratField.className = "ai-studio-field";
  const stratLbl = document.createElement("span");
  stratLbl.textContent = "Seamless loop method";
  const stratSel = document.createElement("select");
  stratSel.id = "ai-i2v-loop-strategy";
  for (const s of LOOP_STRATEGIES) {
    stratSel.add(new Option(s.label, s.id, s.id === prefs.i2vLoopStrategy, s.id === prefs.i2vLoopStrategy));
  }
  stratSel.addEventListener("change", () => {
    prefs.i2vLoopStrategy = stratSel.value;
    savePrefs(prefs);
  });
  stratField.append(stratLbl, stratSel);

  const selModel = I2V_MODELS.find(m => m.id === prefs.i2vModel) || I2V_MODELS[0];
  const statusBox = document.createElement("div");
  statusBox.className = "ai-weights-status";
  statusBox.innerHTML = prefs.i2vEnabled
    ? `<strong>On-demand weights (${selModel.disk}):</strong> Not yet downloaded. Local worker setup will download <em>${selModel.name}</em> only when you confirm installation.`
    : `<strong>Weights status:</strong> Disabled — 0 MB downloaded. Enable above to configure on-demand installation.`;

  ctrlCard.append(h3, optInRow, stratField, statusBox);

  // Right Card: Recommended Open-Weight Models
  const modelsCard = document.createElement("section");
  modelsCard.className = "ai-studio-card";
  const mh3 = document.createElement("h2");
  mh3.textContent = "Recommended Local I2V Models";
  const modelList = document.createElement("div");
  modelList.className = "ai-model-list";
  for (const m of I2V_MODELS) {
    modelList.append(makeModelCard(m, prefs.i2vModel, (id) => {
      prefs.i2vModel = id;
      savePrefs(prefs);
      renderI2vPanel();
    }));
  }
  modelsCard.append(mh3, modelList);

  grid.append(ctrlCard, modelsCard);
  host.append(intro, grid);
}

function renderInpaintPanel() {
  const host = document.getElementById("ai-module-panel-inpaint");
  if (!host) return;
  host.replaceChildren();

  const intro = document.createElement("p");
  intro.className = "ai-page-intro";
  intro.innerHTML = "Mark any area directly on a Battlemap and describe what to add (e.g. <em>&ldquo;burning tavern cart&rdquo;</em>, <em>&ldquo;collapsed bridge&rdquo;</em>, <em>&ldquo;magic summoning circle&rdquo;</em>). A local inpainting model inserts the detail seamlessly in your map&rsquo;s exact art style while keeping unmasked pixels 100% untouched.";

  const grid = document.createElement("div");
  grid.className = "ai-studio-grid";

  const ctrlCard = document.createElement("section");
  ctrlCard.className = "ai-studio-card";
  const h3 = document.createElement("h2");
  h3.textContent = "Battlemap Map Editor (Local Inpainting)";

  const optInRow = document.createElement("label");
  optInRow.className = "ai-optin-row";
  const chk = document.createElement("input");
  chk.id = "ai-inpaint-enable-toggle";
  chk.type = "checkbox";
  chk.checked = Boolean(prefs.inpaintEnabled);
  chk.addEventListener("change", () => {
    prefs.inpaintEnabled = chk.checked;
    savePrefs(prefs);
    renderInpaintPanel();
  });
  const optText = document.createElement("span");
  optText.innerHTML = "<strong>Enable local Battlemap AI Inpainting</strong><small>Off by default · weights only downloaded when activated</small>";
  optInRow.append(chk, optText);

  const selModel = INPAINT_MODELS.find(m => m.id === prefs.inpaintModel) || INPAINT_MODELS[0];
  const statusBox = document.createElement("div");
  statusBox.className = "ai-weights-status";
  statusBox.innerHTML = prefs.inpaintEnabled
    ? `<strong>On-demand weights (${selModel.disk}):</strong> Not yet downloaded. Local worker setup will download <em>${selModel.name}</em> only when you confirm installation.`
    : `<strong>Weights status:</strong> Disabled — 0 MB downloaded. Enable above to configure on-demand installation.`;

  const archNote = document.createElement("p");
  archNote.className = "ai-model-meta";
  archNote.textContent = "Runs 100% locally on the server PC GPU; the Raspberry Pi projector output only receives the rendered stream.";

  ctrlCard.append(h3, optInRow, statusBox, archNote);

  const modelsCard = document.createElement("section");
  modelsCard.className = "ai-studio-card";
  const mh3 = document.createElement("h2");
  mh3.textContent = "Recommended Local Inpainting Models";
  const modelList = document.createElement("div");
  modelList.className = "ai-model-list";
  for (const m of INPAINT_MODELS) {
    modelList.append(makeModelCard(m, prefs.inpaintModel, (id) => {
      prefs.inpaintModel = id;
      savePrefs(prefs);
      renderInpaintPanel();
    }));
  }
  modelsCard.append(mh3, modelList);

  grid.append(ctrlCard, modelsCard);
  host.append(intro, grid);
}

function bootAiStudioSettings() {
  if (typeof document === "undefined") return;
  const tabBar = document.getElementById("ai-module-tabs");
  if (!tabBar || tabBar.dataset.boundAiStudio) return;
  tabBar.dataset.boundAiStudio = "1";

  for (const btn of tabBar.querySelectorAll("button[data-ai-module]")) {
    btn.addEventListener("click", () => {
      setActiveAiModule(btn.dataset.aiModule);
    });
  }

  // When AI settings page opens on a Wargame / RPG board, default cleanly to Battlemap Animator (unless Xeno was requested)
  const mo = new MutationObserver(() => {
    if (document.body?.getAttribute("data-ai-settings-open") === "true") {
      const boardVal = document.getElementById("board-select")?.value || "";
      if (boardVal === "wargame" && activeModule === "xeno") {
        setActiveAiModule("i2v");
      } else {
        setActiveAiModule(activeModule);
      }
    }
  });
  if (document.body) {
    mo.observe(document.body, { attributes: true, attributeFilter: ["data-ai-settings-open"] });
  }
  renderI2vPanel();
  renderInpaintPanel();
}

if (typeof window !== "undefined") {
  window.TT_BEAMER_AI_STUDIO_SETTINGS = {
    setActiveAiModule,
    getPrefs: () => ({ ...prefs }),
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bootAiStudioSettings);
  else bootAiStudioSettings();
}

export { setActiveAiModule };
