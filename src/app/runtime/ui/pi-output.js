function localOutputUrl() {
  const host = location.hostname;
  if (["localhost", "127.0.0.1", "[::1]"].includes(host)) {
    return `${location.origin}/output/`;
  }
  const port = location.port ? `:${location.port}` : "";
  return `http://localhost${port}/output/`;
}

export function chooseInitialOutputTab(camStatus) {
  if (camStatus?.outputMode === "local" || camStatus?.outputMode === "ssh" || camStatus?.outputMode === "manual") {
    return camStatus.outputMode;
  }
  if (camStatus && camStatus.address && !camStatus.localMode) {
    return "ssh";
  }
  return "local";
}

export function formatOutputCameraSummary(camStatus) {
  if (!camStatus || (!camStatus.address && camStatus.status !== "streaming")) {
    if (camStatus?.outputMode === "ssh") {
      return {
        state: "idle",
        text: "Pi / Linux · Not connected",
      };
    }
    if (camStatus?.outputMode === "manual") {
      return {
        state: "idle",
        text: "Manual · Run setup command",
      };
    }
    return {
      state: "idle",
      text: "Not configured",
    };
  }
  const target = camStatus.localMode ? "This PC" : (camStatus.address || "External");
  if (camStatus.status === "streaming") {
    const dims = camStatus.frame?.width && camStatus.frame?.height
      ? ` ${camStatus.frame.width}×${camStatus.frame.height}`
      : "";
    return {
      state: "streaming",
      text: `${target} · Streaming${dims}`,
    };
  }
  if (camStatus.healing) {
    return {
      state: "warn",
      text: `${target} · Recovering camera…`,
    };
  }
  if (camStatus.status === "frozen") {
    return {
      state: "warn",
      text: `${target} · Frozen — recovering…`,
    };
  }
  if (camStatus.localMode) {
    if (camStatus.lastErrorName === "NotAllowedError" || camStatus.lastErrorName === "PermissionDeniedError") {
      return { state: "warn", text: `${target} · Allow camera in /output/` };
    }
    if (camStatus.lastErrorName === "NotFoundError" || camStatus.lastErrorName === "DevicesNotFoundError" || camStatus.videoInputCount === 0) {
      return { state: "warn", text: `${target} · No camera found` };
    }
    if (camStatus.lastErrorName === "NotReadableError") {
      return { state: "warn", text: `${target} · Camera busy` };
    }
    return { state: "warn", text: `${target} · Waiting for /output/` };
  }
  return {
    state: "warn",
    text: `${target} · Waiting for camera`,
  };
}

function bindLocalCameraSetup({ onPaired } = {}) {
  const enableBtn = document.getElementById("camera-local-enable");
  const openOutputBtn = document.getElementById("camera-local-open-output");
  const status = document.getElementById("camera-local-status");
  if (!enableBtn || !openOutputBtn || !status) return { syncStatus() {}, async enable() { return false; } };
  let busy = false;
  let isLocalActive = false;

  function syncStatus(camStatus) {
    isLocalActive = Boolean(camStatus?.localMode);
    enableBtn.hidden = isLocalActive;
    enableBtn.textContent = "Use this PC";
    openOutputBtn.classList.toggle("rd-btn-primary", isLocalActive);
    openOutputBtn.classList.toggle("rd-btn-ghost", !isLocalActive);
    if (isLocalActive && !busy) status.textContent = "";
  }

  async function enable() {
    if (busy) return false;
    busy = true;
    enableBtn.disabled = true;
    status.textContent = "Switching to this PC…";
    try {
      const response = await fetch("/api/camera/pair-local", {
        method: "POST",
        signal: AbortSignal.timeout(4000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(data?.error || `Failed (${response.status}).`);
      status.textContent = "";
      await onPaired?.();
      return true;
    } catch (error) {
      status.textContent = error.message || "Could not enable on this PC.";
      return false;
    } finally {
      busy = false;
      enableBtn.disabled = false;
    }
  }

  enableBtn.addEventListener("click", () => {
    void enable();
  });

  openOutputBtn.addEventListener("click", () => {
    if (!isLocalActive) void enable();
    window.open(localOutputUrl(), "_blank", "noopener");
  });

  return { syncStatus, enable };
}

function bindManualCameraSetup() {
  const row = document.getElementById("camera-setup-command-row");
  const winBtn = document.getElementById("camera-setup-os-windows");
  const linuxBtn = document.getElementById("camera-setup-os-linux");
  const command = document.getElementById("camera-setup-command");
  const status = document.getElementById("camera-setup-status");
  const copy = document.getElementById("camera-setup-copy");
  const renew = document.getElementById("camera-setup-renew");
  if (!row || !command || !status || !copy || !renew) return { activate() {} };

  let activePlatform = "windows";
  let expiresAt = 0;
  let lastInvite = null;
  let loading = false;

  function setPlatform(next) {
    activePlatform = next === "linux" ? "linux" : "windows";
    if (winBtn) winBtn.setAttribute("aria-pressed", String(activePlatform === "windows"));
    if (linuxBtn) linuxBtn.setAttribute("aria-pressed", String(activePlatform === "linux"));
    renderCommand();
  }

  function renderCommand() {
    if (!lastInvite) return;
    const { origin, token } = lastInvite;
    if (activePlatform === "windows") {
      command.value = `$f="$env:TEMP\\ttb-setup.ps1"; iwr -UseBasicParsing '${origin}/scripts/setup-windows-output.ps1' -OutFile $f; powershell -NoProfile -ExecutionPolicy Bypass -File $f '${origin}' '${token}'`;
      status.textContent = "Run in PowerShell · valid 5 min";
    } else {
      const installer = '"$HOME/tt-beamer-pi-setup.sh"';
      command.value = `curl -fsS '${origin}/scripts/setup-pi-output.sh' -o ${installer} && bash ${installer} '${origin}' '${token}'`;
      status.textContent = "Run in terminal · valid 5 min";
    }
  }

  async function loadCommand() {
    if (loading) return;
    loading = true;
    row.hidden = true;
    status.textContent = "Generating command…";
    try {
      const response = await fetch("/api/camera/setup", { method: "POST", signal: AbortSignal.timeout(4000) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      lastInvite = { origin: data.origin, token: data.token };
      expiresAt = data.expiresAt;
      renderCommand();
      row.hidden = false;
    } catch (error) {
      expiresAt = 0;
      lastInvite = null;
      status.textContent = error.message || "Unavailable.";
    } finally {
      loading = false;
    }
  }

  winBtn?.addEventListener("click", () => setPlatform("windows"));
  linuxBtn?.addEventListener("click", () => setPlatform("linux"));
  renew.addEventListener("click", () => void loadCommand());
  copy.addEventListener("click", async () => {
    if (Date.now() >= expiresAt) await loadCommand();
    if (row.hidden) return;
    try {
      await navigator.clipboard.writeText(command.value);
      status.textContent = "Copied.";
    } catch {
      command.focus();
      command.select();
      status.textContent = "Selected — press Ctrl+C.";
    }
  });

  return {
    activate({ force = false } = {}) {
      if (force || Date.now() >= expiresAt) void loadCommand();
    },
    setError(message) {
      if (message) status.textContent = message;
    },
  };
}

function bindPiOutput(dialog, trigger) {
  const summaryEl = document.getElementById("output-camera-active-summary");
  const summaryTextEl = document.getElementById("output-camera-active-summary-text");
  const tabButtons = [...dialog.querySelectorAll("[data-output-tab]")];
  const tabPanels = new Map(tabButtons.map(btn => [btn.dataset.outputTab, document.getElementById(btn.getAttribute("aria-controls"))]));

  const find = document.getElementById("pi-output-find");
  const device = document.getElementById("pi-output-device");
  const discovered = document.getElementById("pi-output-discovered");
  const list = document.getElementById("pi-output-list");
  const address = document.getElementById("pi-output-address");
  const login = document.getElementById("pi-output-login");
  const identity = document.getElementById("pi-output-identity");
  const username = document.getElementById("pi-output-user");
  const password = document.getElementById("pi-output-password");
  const submit = document.getElementById("pi-output-submit");
  const refresh = document.getElementById("pi-output-refresh");
  const repairCamera = document.getElementById("pi-output-repair-camera");
  const restart = document.getElementById("pi-output-restart");
  const repairAudio = document.getElementById("pi-output-repair-audio");
  const status = document.getElementById("pi-output-status");

  let selected;
  let loginAction = "start";
  let busy = false;
  let activeTab = "local";
  let sshScannedInSession = false;
  let tabSessionGen = 0;
  let userSelectedTabInOpen = false;
  let lastCamStatus = null;
  let summaryPollTimer = null;
  let summaryReqSeq = 0;

  function stopSummaryPoll() {
    if (summaryPollTimer) {
      clearInterval(summaryPollTimer);
      summaryPollTimer = null;
    }
  }

  async function refreshCameraSummary() {
    const seq = ++summaryReqSeq;
    try {
      const res = await fetch("/api/camera/status", { cache: "no-store", signal: AbortSignal.timeout(2500) });
      const camStatus = res.ok ? await res.json() : null;
      if (seq !== summaryReqSeq) return lastCamStatus;
      lastCamStatus = camStatus;
      const summary = formatOutputCameraSummary(camStatus);
      if (summaryEl) summaryEl.dataset.state = summary.state;
      if (summaryTextEl) summaryTextEl.textContent = summary.text;
      localSetup.syncStatus(camStatus);
      window.dispatchEvent(new CustomEvent("ttb:output-camera-changed", { detail: camStatus }));
      return camStatus;
    } catch {
      if (seq !== summaryReqSeq) return lastCamStatus;
      lastCamStatus = null;
      if (summaryEl) summaryEl.dataset.state = "idle";
      if (summaryTextEl) summaryTextEl.textContent = "Not configured";
      return null;
    }
  }

  const localSetup = bindLocalCameraSetup({ onPaired: refreshCameraSummary });
  const manualSetup = bindManualCameraSetup();

  async function switchOutputMode(mode, expectedGen) {
    try {
      const response = await fetch("/api/camera/switch-mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
        signal: AbortSignal.timeout(4000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(data?.error || `Failed (${response.status}).`);
      if (expectedGen !== tabSessionGen) return false;
      if (data?.status) {
        summaryReqSeq += 1;
        lastCamStatus = data.status;
        const summary = formatOutputCameraSummary(data.status);
        if (summaryEl) summaryEl.dataset.state = summary.state;
        if (summaryTextEl) summaryTextEl.textContent = summary.text;
        localSetup.syncStatus(data.status);
        window.dispatchEvent(new CustomEvent("ttb:output-camera-changed", { detail: data.status }));
      } else {
        await refreshCameraSummary();
      }
      return true;
    } catch (error) {
      if (expectedGen !== tabSessionGen) return false;
      const msg = error.message || "Could not switch output device.";
      if (mode === "local") {
        const localStatus = document.getElementById("camera-local-status");
        if (localStatus) localStatus.textContent = msg;
      } else if (mode === "ssh") {
        status.textContent = msg;
      } else if (mode === "manual") {
        manualSetup.setError(msg);
      }
      return false;
    }
  }

  function selectTab(tabName, { triggerAuto = true, userInitiated = false } = {}) {
    tabSessionGen += 1;
    const gen = tabSessionGen;
    if (userInitiated) userSelectedTabInOpen = true;
    activeTab = tabPanels.has(tabName) ? tabName : "local";
    for (const btn of tabButtons) {
      const isSelected = btn.dataset.outputTab === activeTab;
      btn.setAttribute("aria-selected", String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
      const panel = tabPanels.get(btn.dataset.outputTab);
      if (panel) panel.hidden = !isSelected;
    }
    if (userInitiated) {
      const needsModeSwitch = activeTab === "local"
        ? !lastCamStatus?.localMode
        : lastCamStatus?.outputMode !== activeTab || Boolean(lastCamStatus?.localMode);
      void (async () => {
        if (needsModeSwitch) {
          await switchOutputMode(activeTab, gen);
          if (!dialog.open || gen !== tabSessionGen) return;
        }
        if (activeTab === "ssh" && !sshScannedInSession && !busy) {
          sshScannedInSession = true;
          void act(() => search(true, gen));
        } else if (activeTab === "manual") {
          manualSetup.activate({ force: needsModeSwitch });
        }
      })();
      return;
    }
    if (!triggerAuto) return;
    if (activeTab === "ssh" && !sshScannedInSession && !busy) {
      sshScannedInSession = true;
      void act(() => search(true, gen));
    } else if (activeTab === "manual") {
      manualSetup.activate();
    }
  }

  for (const btn of tabButtons) {
    btn.addEventListener("click", () => selectTab(btn.dataset.outputTab, { userInitiated: true }));
    btn.addEventListener("keydown", event => {
      const idx = tabButtons.indexOf(btn);
      let nextIdx = -1;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabButtons.length;
      else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = tabButtons.length - 1;
      if (nextIdx < 0) return;
      event.preventDefault();
      const target = tabButtons[nextIdx];
      selectTab(target.dataset.outputTab, { userInitiated: true });
      target.focus();
    });
  }

  async function request(data, timeout = 6500) {
    const response = await fetch("/api/camera/pi-output", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data), signal: AbortSignal.timeout(timeout),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.error || `Request failed (${response.status}).`);
    return result;
  }

  async function act(callback) {
    if (busy) return;
    busy = true;
    const controls = [find, ...device.querySelectorAll("button"), discovered.querySelector("button"), list, submit, refresh, repairCamera, restart, repairAudio].filter(Boolean);
    for (const control of controls) control.disabled = true;
    try { await callback(); }
    catch (error) {
      status.textContent = error.name === "TimeoutError" ? "Host timed out." : error.message;
    } finally {
      busy = false;
      for (const control of controls) control.disabled = false;
    }
  }

  function clearIdentity() {
    login.hidden = true;
    refresh.hidden = true;
    if (repairCamera) repairCamera.hidden = true;
    if (restart) restart.hidden = true;
    repairAudio.hidden = true;
    password.value = "";
    selected = undefined;
  }

  function showLogin(value, result, action = "start") {
    clearIdentity();
    selected = { ...result, address: value };
    loginAction = action;
    username.value = result.username ?? "";
    identity.textContent = result.trusted ? value : `${value} · ${result.fingerprint}`;
    submit.textContent = action === "repair-audio" ? "Repair audio"
      : action === "heal-camera" ? "Repair camera"
      : action === "refresh" ? "Refresh"
      : action === "restart" ? "Restart"
      : result.trusted ? "Start" : "Trust & start";
    login.hidden = false;
    status.textContent = "";
    (result.username ? password : username).focus();
  }

  async function launch(action, fields) {
    const repairing = action === "repair-audio";
    const healingCamera = action === "heal-camera";
    const restarting = action === "restart";
    status.textContent = repairing ? "Repairing HDMI audio…"
      : healingCamera ? "Resetting USB camera…"
      : restarting ? "Restarting host…"
      : action === "refresh" ? "Refreshing…" : "Starting…";
    const response = await request({ action, ...fields }, repairing ? 165000 : healingCamera ? 110000 : 30000);
    selected = { address: response.address, fingerprint: fields.fingerprint, trusted: true,
      username: fields.username ?? selected?.username, autoStart: response.autoStart };
    login.hidden = true;
    refresh.hidden = false;
    if (repairCamera) repairCamera.hidden = false;
    if (restart) restart.hidden = false;
    repairAudio.hidden = false;
    const name = response.hostname || response.address;
    if (restarting) {
      status.textContent = `${name} restarting…`;
      return;
    }
    const parts = [name];
    if (response.display && response.display !== "default") parts.push(response.display);
    if (repairing) {
      parts.push(response.repair === "ready" && response.audio?.status === "ready" ? "Audio ready" : "Audio reset failed");
    } else if (healingCamera) {
      parts.push((response.camera?.status === "healed" || response.camera?.status === "ready")
        ? "Camera healed"
        : response.camera?.device === "no-sudo" ? "Needs passwordless sudo" : "Camera not found");
    } else {
      parts.push(action === "refresh" ? "Refreshed" : "Running");
      if (response.camera?.status === "healed") parts.push("Camera healed");
      else if (response.camera?.status === "ready") parts.push("Camera ready");
      else if (response.camera?.status === "unavailable") parts.push("No USB camera");
    }
    status.textContent = parts.join(" · ");
    void refreshCameraSummary();
  }

  async function identify(value, known, expectedGen = tabSessionGen) {
    clearIdentity();
    status.textContent = `Connecting to ${value}…`;
    const result = known?.trusted ? known : await request({ action: "identify", address: value });
    if (!dialog.open || activeTab !== "ssh" || expectedGen !== tabSessionGen) return;
    if (result.autoStart) {
      try {
        await launch("start", { address: value, fingerprint: result.fingerprint, username: result.username });
        return;
      } catch (error) {
        if (!dialog.open || activeTab !== "ssh" || expectedGen !== tabSessionGen) return;
        showLogin(value, result);
        status.textContent = error.message;
        return;
      }
    }
    showLogin(value, result);
  }

  function runForSelected(action) {
    void act(async () => {
      if (!selected) return;
      const current = selected;
      if (!current.autoStart) {
        showLogin(current.address, current, action);
        return;
      }
      try {
        await launch(action, { address: current.address, fingerprint: current.fingerprint });
      } catch (error) {
        showLogin(current.address, current, action);
        status.textContent = error.message;
      }
    });
  }

  refresh.addEventListener("click", () => runForSelected("refresh"));
  repairCamera?.addEventListener("click", () => runForSelected("heal-camera"));
  restart?.addEventListener("click", () => runForSelected("restart"));
  repairAudio.addEventListener("click", () => runForSelected("repair-audio"));

  let choices = [];
  async function search(reopen = false, expectedGen = tabSessionGen) {
    clearIdentity();
    discovered.hidden = true;
    status.textContent = "Scanning network…";
    const result = await request({ action: "find" }, 23000);
    if (!dialog.open || activeTab !== "ssh" || expectedGen !== tabSessionGen) return;
    const pis = result.devices.filter(item => item.raspberry);
    choices = result.devices;
    function optionGroup(label, devices) {
      const group = document.createElement("optgroup");
      group.label = label;
      group.append(...devices.map(({ address, hostname, trusted }) => new Option(
        `${hostname ? hostname + " · " : ""}${address}${trusted ? " · Paired" : ""}`, address,
      )));
      return group;
    }
    const groups = [];
    if (pis.length) groups.push(optionGroup("Raspberry Pi / Paired", pis));
    const otherDevices = choices.filter(item => !item.raspberry);
    if (otherDevices.length) groups.push(optionGroup("Other SSH hosts", otherDevices));
    list.replaceChildren(...groups);
    discovered.hidden = !choices.length;
    const paired = choices.filter(item => item.autoStart);
    if (reopen && paired.length === 1) {
      await identify(paired[0].address, paired[0], expectedGen);
    } else if (!choices.length) {
      status.textContent = "No SSH host found.";
      address.focus();
    } else {
      status.textContent = "";
      list.focus();
    }
  }

  trigger.addEventListener("click", () => {
    sshScannedInSession = false;
    userSelectedTabInOpen = false;
    lastCamStatus = null;
    stopSummaryPoll();
    dialog.showModal();
    summaryPollTimer = setInterval(() => {
      if (dialog.open) void refreshCameraSummary();
    }, 2000);
    void (async () => {
      const camStatus = await refreshCameraSummary();
      if (!dialog.open || userSelectedTabInOpen) return;
      const initialTab = chooseInitialOutputTab(camStatus);
      selectTab(initialTab, { triggerAuto: true, userInitiated: false });
    })();
  });
  find.addEventListener("click", () => {
    sshScannedInSession = true;
    const gen = tabSessionGen;
    void act(() => search(false, gen));
  });
  discovered.addEventListener("submit", event => {
    event.preventDefault();
    const choice = choices.find(item => item.address === list.value);
    const gen = tabSessionGen;
    if (choice) void act(() => identify(choice.address, choice, gen));
  });
  device.addEventListener("submit", event => {
    event.preventDefault();
    const value = address.value.trim();
    if (!value) {
      status.textContent = "Enter an IPv4 address.";
      address.focus();
      return;
    }
    const gen = tabSessionGen;
    void act(() => identify(value, undefined, gen));
  });
  address.addEventListener("input", clearIdentity);
  login.addEventListener("submit", event => {
    event.preventDefault();
    if (busy) return;
    if (!selected) {
      status.textContent = "Select a host first.";
      return;
    }
    const user = username.value.trim();
    if (!/^[a-z0-9_][a-z0-9_.-]{0,31}$/i.test(user)) {
      status.textContent = "Enter SSH user name.";
      username.focus();
      return;
    }
    if (!password.value) {
      status.textContent = "Enter SSH password.";
      password.focus();
      return;
    }
    void act(async () => {
      const pending = launch(loginAction, { address: selected.address, fingerprint: selected.fingerprint,
        username: user, password: password.value });
      password.value = "";
      await pending;
    });
  });
  dialog.addEventListener("close", () => {
    tabSessionGen += 1;
    stopSummaryPoll();
    password.value = "";
  });
  trigger.hidden = false;
  window.TT_BEAMER_OUTPUT_CAMERA = {
    openDialog: () => trigger.click(),
    getLastStatus: () => lastCamStatus,
    refresh: () => refreshCameraSummary(),
  };
}

if (typeof window !== "undefined" && typeof document !== "undefined" &&
    location.pathname.replace(/\/$/, "") !== "/ssr" && document.body?.dataset?.outputRole !== "final-output") {
  const dialog = document.getElementById("pi-output-dialog");
  const trigger = document.getElementById("pi-output-open");
  if (dialog && trigger) {
    bindPiOutput(dialog, trigger);
  }
}
