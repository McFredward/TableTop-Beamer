// Shared AI Model Access Setup Wizard (Claude Code, OpenAI Codex, Google Antigravity,
// and Anthropic/OpenAI/Google API keys) for TableTop Beamer Core and all cloud AI add-ons.
// Talks strictly to Core's loopback-only `/api/platform/ai/providers*` endpoints.

async function apiJson(url, body = undefined) {
  const res = await fetch(url, {
    cache: "no-store",
    ...(body !== undefined && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const isFinalOutput =
  typeof window !== "undefined" && (
    window.TT_BEAMER_RUNTIME_ENV?.resolveOutputRoleFromLocation?.() === "final-output"
    || /^\/(output|ssr)(\/|$)/.test(location.pathname)
  );

let providerData = null;
let verifyBusy = false;
let verifyFeedback = null; // { providerId, tone: "ok"|"checking"|"error", message }
const draftApiKeyByProvider = Object.create(null);
const draftLoginCodeByProvider = Object.create(null);
const activeSlots = new Map(); // slotEl -> { onReadyCta?: (card) => void, onStatusChanged?: () => void }
let primarySlot = null;
let topbarExtraRenderer = null;

const wizard = {
  step: 1,
  providerId: null,
  setupState: null,
  pollTimer: null,
  autoVerifying: false,
  userChoseStep: false,
};

function stopWizardPolling() {
  if (wizard.pollTimer) {
    clearInterval(wizard.pollTimer);
    wizard.pollTimer = null;
  }
}

export function getProviderSummary() {
  const activeId = providerData?.activeProvider || null;
  const item = providerData?.summary?.catalog?.find(c => c.id === activeId) || null;
  const activeStatus = activeId ? providerData?.statuses?.[activeId] || null : null;
  return {
    configured: Boolean(activeStatus?.authenticated || providerData?.readiness?.ready),
    ready: Boolean(providerData?.readiness?.ready),
    verified: Boolean(activeStatus?.verified || providerData?.readiness?.verified),
    providerId: activeId,
    providerLabel: item?.label || activeId,
    providerKind: item?.kind || activeStatus?.kind || null,
    activeModel: providerData?.activeModel || "",
    accountLabel: activeStatus?.accountLabel || null,
    remoteBlocked: Boolean(providerData?.remoteBlocked),
  };
}

function emitProviderChanged() {
  try {
    window.dispatchEvent(new CustomEvent("ttb:ai-provider-changed", { detail: getProviderSummary() }));
  } catch {}
}

function renderTopbarStatus() {
  const aiPageTopbarStatus = document.getElementById("ai-page-topbar-status");
  if (!aiPageTopbarStatus) return;
  aiPageTopbarStatus.replaceChildren();
  const ready = Boolean(providerData?.readiness?.ready);
  const activeId = providerData?.activeProvider;
  const item = providerData?.summary?.catalog?.find(c => c.id === activeId);
  const pill = document.createElement("span");
  pill.className = `ai-topbar-pill ${ready ? "is-ok" : "is-idle"}`;
  if (ready) {
    pill.textContent = `Connected · ${item?.label || activeId || "AI Provider"}`;
  } else if (providerData?.remoteBlocked) {
    pill.textContent = "Manage on host PC";
  } else {
    pill.textContent = "Not configured";
  }
  aiPageTopbarStatus.append(pill);
  if (typeof topbarExtraRenderer === "function") {
    try { topbarExtraRenderer(aiPageTopbarStatus, { ready, providerData }); } catch {}
  }
}

function notifySlotsChanged() {
  for (const [slotEl, opts] of activeSlots.entries()) {
    if (!slotEl.isConnected) {
      activeSlots.delete(slotEl);
      continue;
    }
    try { opts?.onStatusChanged?.(providerData); } catch {}
  }
}

function renderAllSlots() {
  renderTopbarStatus();
  const slot = primarySlot && primarySlot.isConnected ? primarySlot : null;
  if (slot) {
    const opts = activeSlots.get(slot) || {};
    slot.replaceChildren(buildProviderAccessSection(opts));
  }
  notifySlotsChanged();
}

let inFlightRefreshPromise = null;

export async function refreshProviderData() {
  if (inFlightRefreshPromise) return inFlightRefreshPromise;
  const run = (async () => {
    try {
      providerData = await apiJson("/api/platform/ai/providers");
      if (!wizard.userChoseStep && providerData?.readiness) {
        if (providerData.readiness.ready) {
          wizard.step = 3;
          wizard.providerId = providerData.activeProvider;
        } else {
          wizard.step = 1;
        }
      }
    } catch (err) {
      providerData = { remoteBlocked: true, error: err.message };
    }
    renderAllSlots();
    emitProviderChanged();
    return providerData;
  })().finally(() => {
    if (inFlightRefreshPromise === run) inFlightRefreshPromise = null;
  });
  inFlightRefreshPromise = run;
  return run;
}

async function verifyProviderNow(providerId, { activate = true, advanceToStep3 = true } = {}) {
  if (verifyBusy) return false;
  verifyBusy = true;
  wizard.autoVerifying = true;
  verifyFeedback = {
    providerId,
    tone: "checking",
    message: "Verifying connection & model access…",
  };
  renderAllSlots();
  try {
    const res = await apiJson("/api/platform/ai/providers/verify", { providerId, activate });
    providerData = res;
    const v = res.verification;
    if (res.cliInstalling) {
      verifyFeedback = {
        providerId,
        tone: "checking",
        message: `API key verified! Installing ${v?.cliLabel || "CLI"} for persistent sessions…`,
      };
      wizard.providerId = providerId;
      wizard.step = 2;
      wizard.userChoseStep = true;
      wizard.setupState = {
        providerId,
        phase: "installing",
        progress: 12,
        stage: `Installing ${v?.cliLabel || "CLI"}…`,
        message: `Installing ${v?.cliLabel || "CLI"} automatically for stateful sessions…`,
      };
      startWizardPolling(providerId);
      return true;
    }
    verifyFeedback = {
      providerId,
      tone: "ok",
      message: `Connection verified (${v?.model || res.activeModel || "Account default"}, ${v?.elapsedMs ?? "?"} ms)`,
    };
    if (advanceToStep3) {
      stopWizardPolling();
      wizard.providerId = providerId;
      wizard.step = 3;
      wizard.userChoseStep = true;
    }
    return true;
  } catch (err) {
    if (err.data?.statuses) providerData = err.data;
    verifyFeedback = {
      providerId,
      tone: "error",
      message: `Verification failed: ${err.message}`,
    };
    return false;
  } finally {
    verifyBusy = false;
    wizard.autoVerifying = false;
    renderAllSlots();
    emitProviderChanged();
  }
}

function startWizardPolling(providerId) {
  stopWizardPolling();
  wizard.pollTimer = setInterval(async () => {
    if (wizard.step !== 2 || wizard.providerId !== providerId || verifyBusy) return;
    try {
      const prev = wizard.setupState;
      const st = await apiJson(`/api/platform/ai/providers/setup-status?providerId=${encodeURIComponent(providerId)}`);
      wizard.setupState = st;
      if (st.phase === "verified") {
        delete draftLoginCodeByProvider[providerId];
        stopWizardPolling();
        await refreshProviderData();
        wizard.providerId = providerId;
        wizard.step = 3;
        renderAllSlots();
      } else if (st.phase === "authenticated") {
        delete draftLoginCodeByProvider[providerId];
        stopWizardPolling();
        await verifyProviderNow(providerId, { activate: true, advanceToStep3: true });
      } else if (st.phase === "failed") {
        stopWizardPolling();
        renderAllSlots();
      } else {
        const activeEl = document.activeElement;
        const keepCodeInput = Boolean(
          activeEl?.matches?.("[data-xeno-login-code]")
          && st.phase === "awaiting_login"
          && prev?.phase === "awaiting_login"
          && st.url === prev?.url
          && Boolean(st.needsCodeInput) === Boolean(prev?.needsCodeInput),
        );
        if (keepCodeInput) {
          const statusEl = primarySlot?.querySelector("[data-xeno-login-status]");
          if (statusEl) {
            const elapsed = Number.isFinite(st.elapsedSec) && st.elapsedSec > 0 ? ` (${st.elapsedSec}s)` : "";
            statusEl.textContent = `${st.message || "Waiting for sign-in to finish…"}${elapsed}`;
          }
        } else {
          renderAllSlots();
        }
      }
    } catch {}
  }, 1200);
}

async function beginSubscriptionWizard(providerId) {
  stopWizardPolling();
  wizard.providerId = providerId;
  wizard.step = 2;
  wizard.userChoseStep = true;
  verifyFeedback = null;
  wizard.setupState = {
    providerId,
    phase: "starting",
    progress: 8,
    stage: "Checking installation status…",
    message: "Preparing automatic setup…",
  };
  renderAllSlots();
  try {
    const res = await apiJson("/api/platform/ai/providers/setup", { providerId });
    wizard.setupState = res;
    if (res.phase === "authenticated") {
      if (res.verified) {
        await apiJson("/api/platform/ai/providers/settings", { provider: providerId });
        await refreshProviderData();
        wizard.step = 3;
        renderAllSlots();
      } else {
        await verifyProviderNow(providerId, { activate: true, advanceToStep3: true });
      }
    } else if (res.phase === "installing" || res.phase === "awaiting_login") {
      renderAllSlots();
      startWizardPolling(providerId);
    } else {
      renderAllSlots();
    }
  } catch (err) {
    wizard.setupState = {
      providerId,
      phase: "failed",
      error: err.message,
    };
    renderAllSlots();
  }
}

async function cancelActiveSetup(providerId) {
  stopWizardPolling();
  try {
    await apiJson("/api/platform/ai/providers/cancel-setup", { providerId });
  } catch {}
  wizard.step = 1;
  wizard.setupState = null;
  verifyFeedback = null;
  renderAllSlots();
}

function renderWizardStepper() {
  const nav = document.createElement("ol");
  nav.className = "xeno-wizard-steps";
  const steps = [
    [1, "1. Choose Provider"],
    [2, "2. Connect"],
    [3, "3. Ready"],
  ];
  for (const [num, label] of steps) {
    const li = document.createElement("li");
    li.className = "xeno-wizard-step";
    if (wizard.step === num) li.classList.add("is-current");
    else if (wizard.step > num) li.classList.add("is-done");
    li.textContent = label;
    if (num === 1 && wizard.step > 1 && !verifyBusy) {
      li.classList.add("is-clickable");
      li.addEventListener("click", () => {
        stopWizardPolling();
        wizard.step = 1;
        wizard.userChoseStep = true;
        wizard.setupState = null;
        verifyFeedback = null;
        renderAllSlots();
      });
    }
    nav.append(li);
  }
  return nav;
}

function renderWizardStep1(host) {
  const catalog = providerData.summary.catalog;
  const statuses = providerData.statuses;

  const authedSubs = catalog.filter(c => c.kind === "subscription" && statuses[c.id]?.authenticated);
  if (authedSubs.length > 0 && !providerData.readiness?.ready) {
    const reuseCard = document.createElement("div");
    reuseCard.className = "xeno-wizard-helper-row";
    const txt = document.createElement("span");
    txt.className = "settings-hint";
    txt.textContent = `Existing CLI sign-in detected (${authedSubs.map(c => c.label).join(", ")}) — click to reuse immediately without signing in again:`;
    reuseCard.append(txt);
    for (const item of authedSubs) {
      const st = statuses[item.id];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rd-btn rd-btn-primary xeno-inline-btn";
      btn.textContent = `Use ${item.label}`;
      btn.addEventListener("click", async () => {
        if (st?.verified) {
          await apiJson("/api/platform/ai/providers/settings", { provider: item.id });
          await refreshProviderData();
          wizard.providerId = item.id;
          wizard.step = 3;
          wizard.userChoseStep = true;
          renderAllSlots();
        } else {
          wizard.providerId = item.id;
          wizard.step = 2;
          wizard.userChoseStep = true;
          void verifyProviderNow(item.id, { activate: true, advanceToStep3: true });
        }
      });
      reuseCard.append(btn);
    }
    host.append(reuseCard);
  }

  const makeGroup = (heading, subtitle, items) => {
    const block = document.createElement("div");
    block.className = "xeno-wizard-group";
    const h = document.createElement("h3");
    h.className = "xeno-wizard-group-title";
    h.textContent = heading;
    const sub = document.createElement("p");
    sub.className = "settings-hint";
    sub.textContent = subtitle;
    const grid = document.createElement("div");
    grid.className = "xeno-provider-grid";

    for (const item of items) {
      const st = statuses[item.id];
      const card = document.createElement("button");
      card.type = "button";
      card.className = "xeno-provider-card";
      card.dataset.xenoProviderCard = item.id;
      if (st?.verified) card.classList.add("is-verified");
      else if (st?.authenticated) card.classList.add("is-connected");

      const top = document.createElement("div");
      top.className = "xeno-provider-card-top";
      const name = document.createElement("strong");
      name.textContent = item.label;
      const badge = document.createElement("span");
      badge.className = "xeno-provider-badge";
      if (st?.verified) {
        badge.classList.add("is-ok");
        badge.textContent = "✓ Ready";
      } else if (st?.authenticated) {
        badge.classList.add("is-ready");
        badge.textContent = "Signed In (Reuse)";
      } else if (item.kind === "subscription") {
        badge.textContent = st?.installed ? "Sign In" : "Auto-Setup";
      } else {
        badge.textContent = "API Key";
      }
      top.append(name, badge);

      const desc = document.createElement("span");
      desc.className = "xeno-provider-card-desc";
      desc.textContent = item.shortDesc || "";

      card.append(top, desc);
      card.addEventListener("click", async () => {
        if (item.kind === "subscription") {
          if (st?.authenticated && st?.verified) {
            stopWizardPolling();
            await apiJson("/api/platform/ai/providers/settings", { provider: item.id });
            await refreshProviderData();
            wizard.providerId = item.id;
            wizard.step = 3;
            wizard.userChoseStep = true;
            renderAllSlots();
          } else {
            void beginSubscriptionWizard(item.id);
          }
        } else {
          stopWizardPolling();
          wizard.providerId = item.id;
          wizard.step = 2;
          wizard.userChoseStep = true;
          wizard.setupState = null;
          verifyFeedback = null;
          renderAllSlots();
          if (st?.authenticated && !st?.verified) {
            void verifyProviderNow(item.id, { activate: true, advanceToStep3: true });
          } else {
            primarySlot?.querySelector("input[type='password']")?.focus?.();
          }
        }
      });
      grid.append(card);
    }

    block.append(h, sub, grid);
    host.append(block);
  };

  makeGroup(
    "Use an Existing AI Subscription",
    "No separate API billing — TT-Beamer installs missing modules and launches browser sign-in automatically.",
    catalog.filter(c => c.kind === "subscription"),
  );
  makeGroup(
    "Use Your Own API Key",
    "Pay-as-you-go API key via stateful official CLI (Claude Code, Codex, or Gemini CLI) — auto-installed & verified.",
    catalog.filter(c => c.kind === "api-key"),
  );
}

function renderWizardStep2(host) {
  const providerId = wizard.providerId || providerData.activeProvider;
  const item = providerData.summary.catalog.find(c => c.id === providerId);
  const st = providerData.statuses[providerId];
  if (!item) {
    wizard.step = 1;
    renderWizardStep1(host);
    return;
  }

  const card = document.createElement("div");
  card.className = "xeno-wizard-card";

  const header = document.createElement("div");
  header.className = "xeno-wizard-card-header";
  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "rd-btn rd-btn-ghost xeno-wizard-back-btn";
  backBtn.disabled = verifyBusy;
  backBtn.textContent = "← Providers";
  backBtn.addEventListener("click", () => {
    if (wizard.setupState?.phase === "installing") {
      void cancelActiveSetup(providerId);
      return;
    }
    stopWizardPolling();
    wizard.step = 1;
    wizard.setupState = null;
    verifyFeedback = null;
    renderAllSlots();
  });
  const title = document.createElement("strong");
  title.textContent = `Connect ${item.label}`;
  header.append(backBtn, title);
  card.append(header);

  const fb = verifyFeedback && verifyFeedback.providerId === providerId ? verifyFeedback : null;
  if (fb) {
    const p = document.createElement("p");
    p.className = `xeno-verify-status is-${fb.tone}`;
    p.textContent = fb.message;
    card.append(p);
  }

  if (item.kind === "api-key") {
    const s = wizard.setupState?.providerId === providerId ? wizard.setupState : null;
    if (s && (s.phase === "installing" || s.phase === "failed")) {
      const progress = document.createElement("div");
      progress.className = "xeno-wizard-progress";
      if (s.phase === "installing") {
        const pct = Number.isFinite(s.progress) ? Math.max(5, Math.min(100, s.progress)) : 12;
        const elapsed = Number.isFinite(s.elapsedSec) ? ` (${s.elapsedSec}s)` : "";
        const box = document.createElement("div");
        box.className = "xeno-verify-status is-checking";
        const head = document.createElement("div");
        head.className = "xeno-install-progress-head";
        const stageSpan = document.createElement("span");
        stageSpan.textContent = `${s.stage || `Installing ${item.cliLabel || "CLI"}…`}${elapsed}`;
        const pctSpan = document.createElement("strong");
        pctSpan.textContent = `${pct}%`;
        head.append(stageSpan, pctSpan);
        const bar = document.createElement("progress");
        bar.className = "xeno-install-progress-bar";
        bar.max = 100;
        bar.value = pct;
        box.append(head, bar);
        if (s.lastLogLine) {
          const logLine = document.createElement("div");
          logLine.className = "xeno-install-log-line";
          logLine.textContent = s.lastLogLine;
          box.append(logLine);
        }
        progress.append(box);
        const cancelRow = document.createElement("div");
        cancelRow.className = "xeno-auth-row";
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "rd-btn rd-btn-ghost xeno-inline-btn";
        cancelBtn.textContent = "Cancel Installation";
        cancelBtn.addEventListener("click", () => void cancelActiveSetup(providerId));
        cancelRow.append(cancelBtn);
        progress.append(cancelRow);
      } else {
        const errMsg = document.createElement("p");
        errMsg.className = "xeno-verify-status is-error";
        errMsg.textContent = s.error || `Could not install ${item.cliLabel || "CLI"}.`;
        progress.append(errMsg);
        const retryRow = document.createElement("div");
        retryRow.className = "xeno-auth-row";
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "rd-btn rd-btn-primary xeno-inline-btn";
        retryBtn.textContent = `Retry ${item.cliLabel || "CLI"} Install`;
        retryBtn.addEventListener("click", async () => {
          try {
            const r = await apiJson("/api/platform/ai/providers/install", { providerId });
            wizard.setupState = { ...r, phase: "installing", progress: 12 };
            renderAllSlots();
            startWizardPolling(providerId);
          } catch (e) {
            wizard.setupState = { providerId, phase: "failed", error: e.message };
            renderAllSlots();
          }
        });
        retryRow.append(retryBtn);
        progress.append(retryRow);
      }
      card.append(progress);
      host.append(card);
      return;
    }

    if (item.consoleUrl) {
      const hintRow = document.createElement("div");
      hintRow.className = "xeno-wizard-helper-row";
      const hintText = document.createElement("span");
      hintText.className = "settings-hint";
      hintText.textContent = `Runs via stateful ${item.cliLabel || "CLI"} so the AI keeps session memory. Need a key?`;
      const link = document.createElement("a");
      link.href = item.consoleUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.className = "rd-btn rd-btn-ghost xeno-inline-btn";
      link.textContent = `Open ${item.label} Keys ↗`;
      hintRow.append(hintText, link);
      card.append(hintRow);
    }

    const authRow = document.createElement("div");
    authRow.className = "xeno-auth-row";
    const keyInput = document.createElement("input");
    keyInput.type = "password";
    keyInput.autocomplete = "off";
    keyInput.value = draftApiKeyByProvider[providerId] ?? "";
    keyInput.disabled = verifyBusy;
    keyInput.placeholder = st?.authenticated
      ? `Saved (${st.accountLabel}) — enter a new key to replace`
      : "Paste API key here (verified automatically)";
    keyInput.addEventListener("input", () => {
      draftApiKeyByProvider[providerId] = keyInput.value;
    });

    const saveAndVerify = async () => {
      const candidate = keyInput.value.trim();
      if (!candidate || verifyBusy) return;
      verifyBusy = true;
      verifyFeedback = {
        providerId,
        tone: "checking",
        message: "Verifying API key & stateful CLI setup…",
      };
      renderAllSlots();
      try {
        const res = await apiJson("/api/platform/ai/providers/api-key", {
          providerId,
          apiKey: candidate,
          verify: true,
          activate: true,
        });
        providerData = res;
        delete draftApiKeyByProvider[providerId];
        const v = res.verification;
        if (res.cliInstalling) {
          verifyFeedback = {
            providerId,
            tone: "checking",
            message: `API key verified! Installing ${v?.cliLabel || item.cliLabel || "CLI"} for persistent sessions…`,
          };
          wizard.providerId = providerId;
          wizard.step = 2;
          wizard.userChoseStep = true;
          wizard.setupState = {
            providerId,
            phase: "installing",
            progress: 12,
            stage: `Installing ${v?.cliLabel || item.cliLabel || "CLI"}…`,
            message: `Installing ${v?.cliLabel || item.cliLabel || "CLI"} automatically…`,
          };
          startWizardPolling(providerId);
        } else {
          verifyFeedback = {
            providerId,
            tone: "ok",
            message: `API key verified & connected via ${item.cliLabel || "CLI"} (${v?.model || res.activeModel}, ${v?.elapsedMs ?? "?"} ms)`,
          };
          wizard.providerId = providerId;
          wizard.step = 3;
          wizard.userChoseStep = true;
        }
      } catch (err) {
        verifyFeedback = {
          providerId,
          tone: "error",
          message: `Invalid API key / check failed: ${err.message}`,
        };
      } finally {
        verifyBusy = false;
        renderAllSlots();
        emitProviderChanged();
        if (verifyFeedback?.tone === "error") {
          primarySlot?.querySelector("input[type='password']")?.focus?.();
        }
      }
    };

    keyInput.addEventListener("keydown", e => {
      if (e.key === "Enter") {
        e.preventDefault();
        void saveAndVerify();
      }
    });

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "rd-btn rd-btn-primary xeno-inline-btn";
    saveBtn.dataset.xenoAuthPrimary = "1";
    saveBtn.disabled = verifyBusy;
    saveBtn.textContent = verifyBusy ? "Verifying…" : "Verify & Connect";
    saveBtn.addEventListener("click", () => void saveAndVerify());

    authRow.append(keyInput, saveBtn);
    card.append(authRow);

    if (st?.authenticated) {
      const existingRow = document.createElement("div");
      existingRow.className = "xeno-auth-row";
      const useExistingBtn = document.createElement("button");
      useExistingBtn.type = "button";
      useExistingBtn.className = "rd-btn rd-btn-ghost xeno-inline-btn";
      useExistingBtn.disabled = verifyBusy;
      useExistingBtn.textContent = "Verify & Use Saved Key";
      useExistingBtn.addEventListener("click", () => void verifyProviderNow(providerId, { activate: true, advanceToStep3: true }));
      existingRow.append(useExistingBtn);
      card.append(existingRow);
    }
  } else {
    const s = wizard.setupState || {};
    const progress = document.createElement("div");
    progress.className = "xeno-wizard-progress";

    if (s.phase === "starting" || s.phase === "installing") {
      const pct = Number.isFinite(s.progress) ? Math.max(5, Math.min(100, s.progress)) : 12;
      const elapsed = Number.isFinite(s.elapsedSec) ? ` (${s.elapsedSec}s)` : "";
      const box = document.createElement("div");
      box.className = "xeno-verify-status is-checking";

      const head = document.createElement("div");
      head.className = "xeno-install-progress-head";
      const stageSpan = document.createElement("span");
      stageSpan.textContent = `${s.stage || `Installing ${item.label}…`}${elapsed}`;
      const pctSpan = document.createElement("strong");
      pctSpan.textContent = `${pct}%`;
      head.append(stageSpan, pctSpan);

      const bar = document.createElement("progress");
      bar.className = "xeno-install-progress-bar";
      bar.max = 100;
      bar.value = pct;

      box.append(head, bar);
      if (s.lastLogLine) {
        const logLine = document.createElement("div");
        logLine.className = "xeno-install-log-line";
        logLine.textContent = s.lastLogLine;
        box.append(logLine);
      }
      progress.append(box);

      const cancelRow = document.createElement("div");
      cancelRow.className = "xeno-auth-row";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "rd-btn rd-btn-ghost xeno-inline-btn";
      cancelBtn.textContent = "Cancel Installation";
      cancelBtn.addEventListener("click", () => void cancelActiveSetup(providerId));
      cancelRow.append(cancelBtn);
      progress.append(cancelRow);
    } else if (s.phase === "awaiting_login") {
      const elapsed = Number.isFinite(s.elapsedSec) && s.elapsedSec > 0 ? ` (${s.elapsedSec}s)` : "";
      const msg = document.createElement("p");
      msg.className = "xeno-verify-status is-checking";
      msg.dataset.xenoLoginStatus = "1";
      msg.textContent = `${s.message || `Waiting for ${item.label} sign-in to finish…`}${elapsed}`;
      progress.append(msg);

      if (s.code) {
        const codeBox = document.createElement("div");
        codeBox.className = "xeno-device-code-box";
        const codeLabel = document.createElement("span");
        codeLabel.className = "settings-hint";
        codeLabel.textContent = "One-time code:";
        const codeVal = document.createElement("code");
        codeVal.textContent = s.code;
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "rd-btn rd-btn-ghost xeno-inline-btn";
        copyBtn.textContent = "Copy Code";
        copyBtn.addEventListener("click", () => {
          void navigator.clipboard?.writeText?.(s.code).catch(() => {});
          copyBtn.textContent = "✓ Copied";
        });
        codeBox.append(codeLabel, codeVal, copyBtn);
        progress.append(codeBox);
      }

      const btnRow = document.createElement("div");
      btnRow.className = "xeno-auth-row";
      if (s.url) {
        const openLink = document.createElement("a");
        openLink.href = s.url;
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.className = "rd-btn rd-btn-primary xeno-inline-btn";
        openLink.dataset.xenoAuthPrimary = "1";
        openLink.textContent = `Sign In to ${item.label} ↗`;
        btnRow.append(openLink);
      }
      const retryLoginBtn = document.createElement("button");
      retryLoginBtn.type = "button";
      retryLoginBtn.className = "rd-btn rd-btn-ghost xeno-inline-btn";
      retryLoginBtn.textContent = "Restart Sign-In";
      retryLoginBtn.addEventListener("click", () => void beginSubscriptionWizard(providerId));
      btnRow.append(retryLoginBtn);
      progress.append(btnRow);

      if (s.needsCodeInput) {
        const codeInputRow = document.createElement("div");
        codeInputRow.className = "xeno-auth-row";
        const codeInput = document.createElement("input");
        codeInput.type = "text";
        codeInput.autocomplete = "off";
        codeInput.dataset.xenoLoginCode = "1";
        codeInput.value = draftLoginCodeByProvider[providerId] ?? "";
        codeInput.placeholder = "Paste authorization code (or callback URL) from your browser";
        codeInput.addEventListener("input", () => {
          draftLoginCodeByProvider[providerId] = codeInput.value;
        });
        const sendBtn = document.createElement("button");
        sendBtn.type = "button";
        sendBtn.className = "rd-btn rd-btn-primary xeno-inline-btn";
        sendBtn.textContent = "Submit Code";
        const submitCode = async () => {
          const val = codeInput.value.trim();
          if (!val || sendBtn.disabled) return;
          sendBtn.disabled = true;
          sendBtn.textContent = "Signing in…";
          try {
            const res = await apiJson("/api/platform/ai/providers/login-input", {
              providerId,
              code: val,
            });
            wizard.setupState = res;
            if (res.phase === "verified") {
              delete draftLoginCodeByProvider[providerId];
              stopWizardPolling();
              await refreshProviderData();
              wizard.providerId = providerId;
              wizard.step = 3;
              renderAllSlots();
            } else if (res.phase === "authenticated") {
              delete draftLoginCodeByProvider[providerId];
              stopWizardPolling();
              await verifyProviderNow(providerId, { activate: true, advanceToStep3: true });
            } else {
              renderAllSlots();
            }
          } catch (err) {
            verifyFeedback = { providerId, tone: "error", message: `Code submission failed: ${err.message}` };
            renderAllSlots();
          }
        };
        codeInput.addEventListener("keydown", e => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submitCode();
          }
        });
        sendBtn.addEventListener("click", () => void submitCode());
        codeInputRow.append(codeInput, sendBtn);
        progress.append(codeInputRow);
      }
    } else if (s.phase === "failed") {
      const errP = document.createElement("p");
      errP.className = "xeno-verify-status is-error";
      errP.textContent = `Setup failed: ${s.error || "Unknown error"}`;
      const retryRow = document.createElement("div");
      retryRow.className = "xeno-auth-row";
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "rd-btn rd-btn-primary xeno-inline-btn";
      retryBtn.textContent = "Retry Setup";
      retryBtn.addEventListener("click", () => void beginSubscriptionWizard(providerId));
      retryRow.append(retryBtn);
      progress.append(errP, retryRow);
    } else if (!verifyBusy && !fb) {
      const startBtn = document.createElement("button");
      startBtn.type = "button";
      startBtn.className = "rd-btn rd-btn-primary xeno-inline-btn";
      startBtn.dataset.xenoAuthPrimary = "1";
      startBtn.textContent = `Install & Sign In to ${item.label}`;
      startBtn.addEventListener("click", () => void beginSubscriptionWizard(providerId));
      progress.append(startBtn);
    }

    if (fb?.tone === "error") {
      const retryRow = document.createElement("div");
      retryRow.className = "xeno-auth-row";
      const retryVerifyBtn = document.createElement("button");
      retryVerifyBtn.type = "button";
      retryVerifyBtn.className = "rd-btn rd-btn-primary xeno-inline-btn";
      retryVerifyBtn.disabled = verifyBusy;
      retryVerifyBtn.textContent = "Retry Verification";
      retryVerifyBtn.addEventListener("click", () => void verifyProviderNow(providerId, { activate: true, advanceToStep3: true }));
      retryRow.append(retryVerifyBtn);
      progress.append(retryRow);
    }

    card.append(progress);
  }

  host.append(card);
}

function renderWizardStep3(host, opts = {}) {
  const activeId = providerData.activeProvider;
  const item = providerData.summary.catalog.find(c => c.id === activeId);
  const activeStatus = providerData.statuses[activeId];

  const card = document.createElement("div");
  card.className = "xeno-wizard-card is-ready";

  const statusP = document.createElement("p");
  const fb = verifyFeedback && verifyFeedback.providerId === activeId ? verifyFeedback : null;
  if (fb) {
    statusP.className = `xeno-verify-status is-${fb.tone}`;
    statusP.textContent = fb.message;
  } else if (activeStatus?.verified) {
    statusP.className = "xeno-verify-status is-ok";
    const ms = activeStatus.verification?.elapsedMs ? ` · ${activeStatus.verification.elapsedMs} ms` : "";
    statusP.textContent = `✓ ${item?.label || activeId} connected & verified (${activeStatus.accountLabel || providerData.activeModel || "Account default"}${ms})`;
  } else {
    statusP.className = "xeno-verify-status is-ok";
    statusP.textContent = `✓ ${item?.label || activeId} connected (${activeStatus?.accountLabel || activeStatus?.detail || ""})`;
  }
  card.append(statusP);

  if (typeof opts.renderReadyCta === "function") {
    try { opts.renderReadyCta(card, { providerData }); } catch {}
  }

  const fieldsGrid = document.createElement("div");
  fieldsGrid.className = "xeno-wizard-fields-grid";

  const modelLabel = document.createElement("label");
  modelLabel.textContent = "Model";
  const modelSelect = document.createElement("select");
  const models = activeStatus?.models ?? [];
  const curModel = providerData.activeModel || "";
  if (activeId === "antigravity-cli") {
    modelSelect.add(new Option("Account default (auto)", "", !curModel, !curModel));
  }
  if (curModel && !models.includes(curModel)) modelSelect.add(new Option(curModel, curModel, true, true));
  for (const m of models) modelSelect.add(new Option(m, m, false, m === curModel));
  modelSelect.addEventListener("change", async () => {
    providerData = await apiJson("/api/platform/ai/providers/settings", { model: modelSelect.value });
    renderAllSlots();
    emitProviderChanged();
  });
  modelLabel.append(modelSelect);

  const effortLabel = document.createElement("label");
  effortLabel.textContent = "Reasoning Effort";
  const effortSelect = document.createElement("select");
  for (const e of ["low", "medium", "high"]) {
    effortSelect.add(new Option(e, e, false, e === providerData.effort));
  }
  effortSelect.addEventListener("change", async () => {
    providerData = await apiJson("/api/platform/ai/providers/settings", { effort: effortSelect.value });
    renderAllSlots();
  });
  effortLabel.append(effortSelect);

  fieldsGrid.append(modelLabel, effortLabel);
  card.append(fieldsGrid);

  const actionsRow = document.createElement("div");
  actionsRow.className = "xeno-auth-row";

  const changeBtn = document.createElement("button");
  changeBtn.type = "button";
  changeBtn.className = "rd-btn rd-btn-ghost xeno-inline-btn";
  changeBtn.disabled = verifyBusy;
  changeBtn.textContent = "Switch Provider";
  changeBtn.addEventListener("click", () => {
    stopWizardPolling();
    wizard.step = 1;
    wizard.userChoseStep = true;
    wizard.setupState = null;
    verifyFeedback = null;
    renderAllSlots();
  });

  const testBtn = document.createElement("button");
  testBtn.type = "button";
  testBtn.className = "rd-btn rd-btn-ghost xeno-inline-btn";
  testBtn.disabled = verifyBusy;
  testBtn.textContent = verifyBusy ? "Verifying…" : "Test Connection";
  testBtn.addEventListener("click", () => void verifyProviderNow(activeId, { activate: true, advanceToStep3: true }));

  const disconnectBtn = document.createElement("button");
  disconnectBtn.type = "button";
  disconnectBtn.className = "rd-btn rd-btn-ghost xeno-inline-btn";
  disconnectBtn.disabled = verifyBusy;
  disconnectBtn.textContent = activeStatus?.kind === "api-key" ? "Remove Key" : "Sign Out";
  disconnectBtn.addEventListener("click", async () => {
    verifyFeedback = null;
    if (activeStatus?.kind === "api-key") {
      providerData = await apiJson("/api/platform/ai/providers/api-key", { providerId: activeId, clear: true });
    } else {
      await apiJson("/api/platform/ai/providers/logout", { providerId: activeId });
      providerData = await apiJson("/api/platform/ai/providers");
    }
    wizard.step = 1;
    wizard.userChoseStep = true;
    renderAllSlots();
    emitProviderChanged();
  });

  actionsRow.append(changeBtn, testBtn, disconnectBtn);
  card.append(actionsRow);
  host.append(card);
}

function buildProviderAccessSection(opts = {}) {
  const provBox = document.createElement("section");
  provBox.className = "ai-page-panel xeno-wizard";

  const provHeading = document.createElement("h2");
  provHeading.className = "ai-page-panel-title";
  provHeading.textContent = "AI Model Access";
  provBox.append(provHeading);

  const sharedHint = document.createElement("p");
  sharedHint.className = "settings-hint";
  sharedHint.textContent = "Shared across all installed boards with cloud AI features — sign in once per CLI or API key and reuse it everywhere.";
  provBox.append(sharedHint);

  if (providerData?.remoteBlocked) {
    const p = document.createElement("p");
    p.className = "settings-hint";
    p.textContent = "For security, AI provider credentials and subscription sign-in can only be managed directly on the TT-Beamer host (localhost).";
    provBox.append(p);
  } else if (providerData?.statuses) {
    provBox.append(renderWizardStepper());
    if (wizard.step === 1) renderWizardStep1(provBox);
    else if (wizard.step === 2) renderWizardStep2(provBox);
    else renderWizardStep3(provBox, opts);
  } else {
    const p = document.createElement("p");
    p.className = "settings-hint";
    p.textContent = "Loading AI provider status…";
    provBox.append(p);
  }
  return provBox;
}

const api = {
  mountProviderSetup(targetEl, opts = {}) {
    if (primarySlot && primarySlot !== targetEl) {
      primarySlot.replaceChildren();
    }
    primarySlot = targetEl || null;
    if (targetEl) {
      activeSlots.set(targetEl, opts && typeof opts === "object" ? opts : {});
    }
    if (providerData?.readiness?.ready && !wizard.userChoseStep) {
      wizard.step = 3;
      wizard.providerId = providerData.activeProvider;
    }
    if (primarySlot) {
      renderAllSlots();
      if (!providerData) void refreshProviderData();
    } else {
      renderTopbarStatus();
    }
    return () => {
      activeSlots.delete(targetEl);
      if (primarySlot === targetEl) {
        primarySlot.replaceChildren();
        primarySlot = null;
        renderTopbarStatus();
      }
    };
  },
  restoreDefaultSlot() {
    if (primarySlot) {
      primarySlot.replaceChildren();
      activeSlots.delete(primarySlot);
      primarySlot = null;
      renderTopbarStatus();
    }
  },
  setTopbarExtraRenderer(fn) {
    topbarExtraRenderer = typeof fn === "function" ? fn : null;
    renderTopbarStatus();
  },
  resetWizardStep(step = 1) {
    stopWizardPolling();
    wizard.step = step;
    wizard.userChoseStep = true;
    wizard.setupState = null;
    verifyFeedback = null;
    renderAllSlots();
  },
  openApiKeyProvider(providerId) {
    if (!providerId) return;
    stopWizardPolling();
    wizard.providerId = providerId;
    wizard.step = 2;
    wizard.userChoseStep = true;
    wizard.setupState = null;
    verifyFeedback = null;
    renderAllSlots();
    primarySlot?.querySelector("input[type='password']")?.focus?.();
  },
  getWizardStep: () => wizard.step,
  stopPolling: stopWizardPolling,
  refresh: () => refreshProviderData(),
  getSummary: () => getProviderSummary(),
  getProviderData: () => providerData,
  renderTopbarStatus,
};

if (typeof window !== "undefined" && !isFinalOutput) {
  window.TT_BEAMER_AI_ACCESS = api;
  window.addEventListener("ttb:ai-settings-closed", () => stopWizardPolling());
  void refreshProviderData();
}

export default api;
