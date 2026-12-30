// Core "+ New board" Wizard & Empty-State Actions controller.
//
// Works completely standalone with zero add-ons installed:
//   - Create a board from an image (PNG, JPG, WEBP)
//   - Import an exported TT-Beamer .zip board package
//
// Add-ons that offer optional per-board modular features (such as Wargame / RPG)
// may register an optional Step 3 via `registerOptionalFeaturesProvider(...)`.

let optionalFeaturesProvider = null;

function createDefaultWizardState(category = "boardgame") {
  const isPackage = category === "package";
  return {
    step: 1,
    category: isPackage ? "package" : "boardgame",
    name: "",
    imageFile: null,
    packageFile: null,
    extra: optionalFeaturesProvider?.createDefaultState?.() ?? {},
    busy: false,
    error: "",
  };
}

let wizard = createDefaultWizardState("boardgame");

function labeledField(caption, control, { className = "platform-field", hint = "" } = {}) {
  const wrap = document.createElement("label");
  wrap.className = className;
  const span = document.createElement("span");
  span.className = "platform-field-label";
  span.textContent = caption;
  wrap.append(span, control);
  if (hint) {
    const h = document.createElement("span");
    h.className = "platform-field-hint";
    h.textContent = hint;
    wrap.append(h);
  }
  return wrap;
}

function checkboxRow(caption, checked, onChange, hint = "") {
  const wrap = document.createElement("label");
  wrap.className = "platform-check-row";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = Boolean(checked);
  input.addEventListener("change", () => onChange(input.checked));
  const copy = document.createElement("span");
  copy.className = "platform-check-copy";
  const title = document.createElement("strong");
  title.textContent = caption;
  copy.append(title);
  if (hint) {
    const h = document.createElement("small");
    h.textContent = hint;
    copy.append(h);
  }
  wrap.append(input, copy);
  return { wrap, input };
}

function applyWizardCategoryPreset(category) {
  const prevName = wizard.name;
  const prevFile = wizard.imageFile;
  const prevPkg = wizard.packageFile;
  wizard = {
    ...createDefaultWizardState(category),
    step: wizard.step,
    name: prevName,
    imageFile: prevFile,
    packageFile: prevPkg,
  };
}

function setWizardStatus(msg) {
  wizard.error = msg || "";
  const el = document.getElementById("new-board-wizard-status");
  if (el) el.textContent = wizard.error;
}

export function openNewBoardWizard() {
  const dialog = document.getElementById("new-board-wizard-dialog");
  if (!dialog) return;
  wizard = createDefaultWizardState("boardgame");
  renderNewBoardWizard();
  if (!dialog.open) {
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }
}

export function closeNewBoardWizard() {
  const dialog = document.getElementById("new-board-wizard-dialog");
  if (!dialog) return;
  if (typeof dialog.close === "function" && dialog.open) dialog.close();
  else dialog.removeAttribute("open");
}

function hasOptionalStep3() {
  return Boolean(optionalFeaturesProvider && typeof optionalFeaturesProvider.renderStep === "function");
}

async function submitNewBoardWizard() {
  const isPackage = wizard.category === "package";
  if (isPackage && !wizard.packageFile) {
    wizard.step = 2;
    setWizardStatus("Please choose a .zip board package file first.");
    renderNewBoardWizard();
    return;
  }
  if (!isPackage && !wizard.imageFile) {
    wizard.step = 2;
    setWizardStatus("Please choose a board image (PNG, JPG, or WEBP) first.");
    renderNewBoardWizard();
    return;
  }
  const boardName = wizard.name.trim()
    || (wizard.imageFile ? wizard.imageFile.name.replace(/\.[^.]+$/, "").trim() : "New Board");

  wizard.busy = true;
  setWizardStatus(isPackage ? `Uploading ${wizard.packageFile.name}…` : "Creating board…");
  renderNewBoardWizard();

  try {
    let createdBoardId = "";
    if (isPackage) {
      const renameTo = wizard.name.trim();
      const url = renameTo
        ? `/api/boards/bundle-import?renameTo=${encodeURIComponent(renameTo)}`
        : "/api/boards/bundle-import";
      const resp = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: wizard.packageFile,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error || `Package import failed (${resp.status})`);
      createdBoardId = data.boardId ?? "";
    } else {
      const form = new FormData();
      form.append("image", wizard.imageFile, wizard.imageFile.name);
      form.append("boardName", boardName);
      const uploadResp = await fetch("/api/boards/import", { method: "POST", body: form });
      const uploadData = await uploadResp.json().catch(() => ({}));
      if (!uploadResp.ok) throw new Error(uploadData?.error || `Image upload failed (${uploadResp.status})`);
      createdBoardId = uploadData.boardId ?? uploadData.board?.boardId ?? "";

      if (createdBoardId && typeof optionalFeaturesProvider?.applyAfterCreate === "function") {
        await optionalFeaturesProvider.applyAfterCreate(createdBoardId, wizard.extra);
      }
    }

    let activatedLive = false;
    try {
      const zl = window.TT_BEAMER_RUNTIME_ZONE_LOADER;
      const gd = window.TT_BEAMER_RUNTIME_GLOBAL_DEFAULTS;
      if (createdBoardId && zl?.loadExternalBoardZones) {
        await zl.loadExternalBoardZones();
        if (gd?.fetchGlobalDefaultsPayload && gd?.applyGlobalDefaultsPayloadToState) {
          try {
            const loaded = await gd.fetchGlobalDefaultsPayload();
            gd.applyGlobalDefaultsPayloadToState(loaded.payload);
          } catch { /* best-effort */ }
        }
        zl.activateImportedBoard?.(createdBoardId, isPackage ? "bundle-import" : "new-board-wizard");
        zl.syncBoardSelectOptions?.();
        if (typeof optionalFeaturesProvider?.afterActivate === "function") {
          await optionalFeaturesProvider.afterActivate(createdBoardId);
        }
        activatedLive = true;
      }
    } catch { /* fallback to reload */ }

    wizard.busy = false;
    closeNewBoardWizard();
    if (!activatedLive) window.location.reload();
  } catch (err) {
    wizard.busy = false;
    setWizardStatus(err.message || "Could not create board.");
    renderNewBoardWizard();
  }
}

function renderNewBoardWizard() {
  const stepsEl = document.getElementById("new-board-wizard-steps");
  const body = document.getElementById("new-board-wizard-body");
  const statusEl = document.getElementById("new-board-wizard-status");
  const footer = document.getElementById("new-board-wizard-footer");
  if (!body || !footer) return;

  const isPackage = wizard.category === "package";
  const showStep3 = !isPackage && hasOptionalStep3();
  const totalSteps = showStep3 ? 3 : 2;
  const stepNames = isPackage
    ? ["1. Source", "2. Import .zip Package"]
    : showStep3
      ? ["1. Source", "2. Name & Board Image", "3. Optional Features"]
      : ["1. Source", "2. Name & Board Image"];

  if (stepsEl) {
    stepsEl.textContent = stepNames.map((s, i) => (i + 1 === wizard.step ? `[ ${s} ]` : s)).join("   ·   ");
  }
  if (statusEl) statusEl.textContent = wizard.error;
  body.replaceChildren();
  footer.replaceChildren();

  // Step 1: Board Game (from image) OR Import Package (.zip)
  if (wizard.step === 1) {
    const intro = document.createElement("p");
    intro.className = "settings-hint";
    intro.textContent = "Create a custom board from an image or import a shared .zip board package.";
    body.append(intro);

    const cards = document.createElement("div");
    cards.className = "platform-category-grid";
    for (const cat of [
      { id: "boardgame", title: "Board Game", desc: "Printed board photo with rooms, zones & animations." },
      { id: "package", title: "Import Package (.zip)", desc: "Import a complete board package with artwork, rooms, animations, sounds & calibrations." },
    ]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "platform-category-card";
      if (wizard.category === cat.id) btn.classList.add("is-active");
      const t = document.createElement("strong");
      t.textContent = cat.title;
      const d = document.createElement("span");
      d.textContent = cat.desc;
      btn.append(t, d);
      btn.addEventListener("click", () => {
        applyWizardCategoryPreset(cat.id);
        wizard.error = "";
        renderNewBoardWizard();
      });
      cards.append(btn);
    }
    body.append(cards);

    const tip = document.createElement("p");
    tip.className = "settings-hint";
    tip.textContent = typeof optionalFeaturesProvider?.step1Tip === "string" && optionalFeaturesProvider.step1Tip
      ? optionalFeaturesProvider.step1Tip
      : "Tip: Ready-made boards and game systems can also be installed directly under Settings → Add-ons.";
    body.append(tip);
  }

  // Step 2: Import .zip OR Name & Board Image
  if (wizard.step === 2 && isPackage) {
    const pickerWrap = document.createElement("div");
    pickerWrap.className = "platform-field";
    const pickerTitle = document.createElement("span");
    pickerTitle.className = "platform-field-label";
    pickerTitle.textContent = "Package file (.zip)";
    const pickerLbl = document.createElement("label");
    pickerLbl.className = "bundle-file-picker platform-file-picker";
    const pkgIn = document.createElement("input");
    pkgIn.id = "wizard-package-file";
    pkgIn.type = "file";
    pkgIn.accept = ".zip,application/zip";
    pkgIn.addEventListener("change", () => {
      const f = pkgIn.files?.[0] ?? null;
      wizard.packageFile = f;
      if (f && !wizard.name.trim()) {
        wizard.name = f.name.replace(/\.zip$/i, "").trim();
      }
      wizard.error = "";
      renderNewBoardWizard();
    });
    const pickerCta = document.createElement("span");
    pickerCta.className = "bundle-file-picker-cta";
    pickerCta.textContent = wizard.packageFile ? "Change .zip file" : "Choose .zip file";
    pickerLbl.append(pkgIn, pickerCta);
    const pkgHint = document.createElement("span");
    pkgHint.className = "platform-field-hint";
    pkgHint.textContent = wizard.packageFile
      ? `Selected: ${wizard.packageFile.name} (${(wizard.packageFile.size / (1024 * 1024)).toFixed(1)} MB)`
      : "Choose an exported TT-Beamer .zip board package.";
    pickerWrap.append(pickerTitle, pickerLbl, pkgHint);
    body.append(pickerWrap);

    const renameIn = document.createElement("input");
    renameIn.id = "wizard-board-name";
    renameIn.type = "text";
    renameIn.value = wizard.name;
    renameIn.placeholder = "Optional — leave empty to keep the package's board name";
    renameIn.addEventListener("input", () => { wizard.name = renameIn.value; });
    body.append(labeledField("Board name (optional)", renameIn));
  } else if (wizard.step === 2) {
    const nameIn = document.createElement("input");
    nameIn.id = "wizard-board-name";
    nameIn.type = "text";
    nameIn.value = wizard.name;
    nameIn.placeholder = "e.g. Zombicide Main Board";
    nameIn.addEventListener("input", () => { wizard.name = nameIn.value; });
    body.append(labeledField("Board name", nameIn));

    const imgWrap = document.createElement("div");
    imgWrap.className = "platform-field";
    const imgTitle = document.createElement("span");
    imgTitle.className = "platform-field-label";
    imgTitle.textContent = "Board image";
    const imgLbl = document.createElement("label");
    imgLbl.className = "bundle-file-picker platform-file-picker";
    const fileIn = document.createElement("input");
    fileIn.id = "wizard-board-image";
    fileIn.type = "file";
    fileIn.accept = "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp";
    fileIn.addEventListener("change", () => {
      const f = fileIn.files?.[0] ?? null;
      wizard.imageFile = f;
      if (f && !wizard.name.trim()) {
        wizard.name = f.name.replace(/\.[^.]+$/, "").trim();
        nameIn.value = wizard.name;
      }
      wizard.error = "";
      renderNewBoardWizard();
    });
    const imgCta = document.createElement("span");
    imgCta.className = "bundle-file-picker-cta";
    imgCta.textContent = wizard.imageFile ? "Change image" : "Choose image";
    imgLbl.append(fileIn, imgCta);
    const imgHint = document.createElement("span");
    imgHint.className = "platform-field-hint";
    imgHint.textContent = wizard.imageFile
      ? `Selected: ${wizard.imageFile.name}`
      : "Required for printed board games (PNG, JPG, or WEBP).";
    imgWrap.append(imgTitle, imgLbl, imgHint);
    body.append(imgWrap);
  }

  // Step 3: Optional modular features (only when registered by a modular add-on)
  if (wizard.step === 3 && showStep3) {
    optionalFeaturesProvider.renderStep(body, wizard.extra, {
      rerender: renderNewBoardWizard,
      labeledField,
      checkboxRow,
    });
  }

  // Footer Navigation
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "rd-btn rd-btn-ghost";
  cancelBtn.textContent = "Cancel";
  cancelBtn.disabled = wizard.busy;
  cancelBtn.addEventListener("click", closeNewBoardWizard);

  const right = document.createElement("div");
  right.className = "new-board-wizard-footer-right";

  if (wizard.step > 1) {
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "rd-btn rd-btn-ghost";
    backBtn.textContent = "← Back";
    backBtn.disabled = wizard.busy;
    backBtn.addEventListener("click", () => {
      wizard.step -= 1;
      wizard.error = "";
      renderNewBoardWizard();
    });
    right.append(backBtn);
  }

  if (wizard.step < totalSteps) {
    const nextBtn = document.createElement("button");
    nextBtn.id = "new-board-wizard-next";
    nextBtn.type = "button";
    nextBtn.className = "rd-btn rd-btn-primary";
    nextBtn.textContent = "Next →";
    nextBtn.disabled = wizard.busy;
    nextBtn.addEventListener("click", () => {
      if (wizard.step === 2 && !isPackage && !wizard.imageFile) {
        setWizardStatus("Please choose a board image (PNG, JPG, or WEBP) before continuing.");
        return;
      }
      wizard.step += 1;
      wizard.error = "";
      renderNewBoardWizard();
    });
    right.append(nextBtn);
  } else {
    const createBtn = document.createElement("button");
    createBtn.id = "new-board-wizard-create";
    createBtn.type = "button";
    createBtn.className = "rd-btn rd-btn-primary";
    createBtn.textContent = wizard.busy
      ? (isPackage ? "Importing…" : "Creating…")
      : (isPackage ? "Import package" : "Create board");
    createBtn.disabled = wizard.busy;
    createBtn.addEventListener("click", () => void submitNewBoardWizard());
    right.append(createBtn);
  }

  footer.append(cancelBtn, right);
}

export function registerOptionalFeaturesProvider(provider) {
  optionalFeaturesProvider = provider && typeof provider === "object" ? provider : null;
  return () => {
    if (optionalFeaturesProvider === provider) optionalFeaturesProvider = null;
  };
}

function openAddonStoreEntry() {
  if (typeof window.TT_BEAMER_EXTENSIONS_UI?.openStore === "function") {
    window.TT_BEAMER_EXTENSIONS_UI.openStore({ tab: "store" });
    return;
  }
  document.getElementById("open-settings-view")?.click();
  document.getElementById("settings-subtab-addons")?.click();
}

function wireEmptyStateButtons() {
  document.getElementById("empty-state-open-addons")?.addEventListener("click", openAddonStoreEntry);
  document.getElementById("sidebar-empty-open-addons")?.addEventListener("click", openAddonStoreEntry);
  document.getElementById("settings-empty-open-addons")?.addEventListener("click", openAddonStoreEntry);
  document.getElementById("empty-state-new-board")?.addEventListener("click", () => {
    openNewBoardWizard();
  });
  document.getElementById("sidebar-empty-new-board")?.addEventListener("click", () => {
    openNewBoardWizard();
  });
}

function wireWizardDom() {
  document.getElementById("new-board-wizard-open")?.addEventListener("click", openNewBoardWizard);
  document.getElementById("new-board-wizard-close")?.addEventListener("click", closeNewBoardWizard);
  const dialog = document.getElementById("new-board-wizard-dialog");
  dialog?.addEventListener("click", (event) => {
    if (event.target === dialog && !wizard.busy) closeNewBoardWizard();
  });
  wireEmptyStateButtons();
}

const api = {
  open: openNewBoardWizard,
  close: closeNewBoardWizard,
  registerOptionalFeaturesProvider,
};

if (typeof window !== "undefined") {
  window.TT_BEAMER_NEW_BOARD_WIZARD = api;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wireWizardDom);
  else wireWizardDom();
}

export default api;
