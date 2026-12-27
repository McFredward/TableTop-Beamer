function localOutputUrl() {
  const host = location.hostname;
  if (["localhost", "127.0.0.1", "[::1]"].includes(host)) {
    return `${location.origin}/output/`;
  }
  const port = location.port ? `:${location.port}` : "";
  return `http://localhost${port}/output/`;
}

export function chooseInitialOutputTab(camStatus) {
  if (camStatus && camStatus.address && !camStatus.localMode) {
    return "ssh";
  }
  return "local";
}

export function formatOutputCameraSummary(camStatus) {
  if (!camStatus || (!camStatus.address && camStatus.status !== "streaming")) {
    return {
      state: "idle",
      text: "No board camera paired yet — choose your setup below.",
    };
  }
  const target = camStatus.localMode
    ? "This PC (127.0.0.1)"
    : (camStatus.address || "External camera");
  if (camStatus.status === "streaming") {
    const dims = camStatus.frame?.width && camStatus.frame?.height
      ? ` (${camStatus.frame.width} × ${camStatus.frame.height})`
      : "";
    return {
      state: "streaming",
      text: `Active: ${target} · Camera streaming${dims}`,
    };
  }
  if (camStatus.healing) {
    return {
      state: "warn",
      text: `Paired: ${target} · Auto-healing camera…`,
    };
  }
  if (camStatus.status === "frozen") {
    return {
      state: "warn",
      text: `Paired: ${target} · Camera image frozen — recovering…`,
    };
  }
  return {
    state: "warn",
    text: camStatus.localMode
      ? `Paired: ${target} · Open /output/ and allow camera access`
      : `Paired: ${target} · Waiting for camera stream`,
  };
}

function bindLocalCameraSetup({ onPaired } = {}) {
  const enableBtn = document.getElementById("camera-local-enable");
  const openOutputBtn = document.getElementById("camera-local-open-output");
  const status = document.getElementById("camera-local-status");
  if (!enableBtn || !openOutputBtn || !status) return { syncStatus() {} };
  let busy = false;

  function syncStatus(camStatus) {
    const isLocalActive = Boolean(camStatus?.localMode);
    enableBtn.textContent = isLocalActive ? "Enabled on this PC" : "Use camera on this PC";
    if (isLocalActive && camStatus?.status === "streaming") {
      status.textContent = "This PC is streaming the board camera from /output/.";
    } else if (isLocalActive && !status.textContent) {
      status.textContent = "Ready on this PC. Open /output/ on the projector display and allow camera access.";
    }
  }

  enableBtn.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    enableBtn.disabled = true;
    status.textContent = "Enabling board camera on this PC…";
    try {
      const response = await fetch("/api/camera/pair-local", {
        method: "POST",
        signal: AbortSignal.timeout(4000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(data?.error || `Local camera setup failed (${response.status}).`);
      status.textContent = "Enabled for this PC. Open /output/ on the projector display and allow camera access in the browser.";
      await onPaired?.();
    } catch (error) {
      status.textContent = error.message || "Could not enable the camera on this PC.";
    } finally {
      busy = false;
      enableBtn.disabled = false;
    }
  });

  openOutputBtn.addEventListener("click", () => {
    window.open(localOutputUrl(), "_blank", "noopener");
  });

  return { syncStatus };
}

function bindManualCameraSetup() {
  const row = document.getElementById("camera-setup-command-row");
  const winBtn = document.getElementById("camera-setup-os-windows");
  const linuxBtn = document.getElementById("camera-setup-os-linux");
  const commandLabel = document.getElementById("camera-setup-command-label");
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
      if (commandLabel) commandLabel.textContent = "Command to run in Windows PowerShell";
      command.value = `iwr -UseBasicParsing '${origin}/scripts/setup-windows-output.ps1' -OutFile "$env:TEMP\\tt-beamer-win-setup.ps1"; powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\tt-beamer-win-setup.ps1" '${origin}' '${token}'`;
      status.textContent = "Run in Windows PowerShell within five minutes. In Chrome or Edge, allow camera access. Output switches to fullscreen when the first image arrives.";
    } else {
      if (commandLabel) commandLabel.textContent = "Command to run on the Raspberry Pi / Linux host";
      const installer = '"$HOME/tt-beamer-pi-setup.sh"';
      command.value = `curl -fsS '${origin}/scripts/setup-pi-output.sh' -o ${installer} && bash ${installer} '${origin}' '${token}'`;
      status.textContent = "Run in a terminal on the Linux desktop within five minutes. In Chromium or Chrome, allow camera access. Output switches to fullscreen when the first image arrives.";
    }
  }

  async function loadCommand() {
    if (loading) return;
    loading = true;
    row.hidden = true;
    status.textContent = "Preparing a setup command…";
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
      status.textContent = error.message || "Camera setup is unavailable. Close and reopen the dialog to try again.";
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
    const targetShell = activePlatform === "windows" ? "Windows PowerShell" : "terminal";
    try {
      await navigator.clipboard.writeText(command.value);
      status.textContent = `Copied. Paste the command into ${targetShell} and allow camera access in the browser.`;
    } catch {
      command.focus();
      command.select();
      status.textContent = `The command is selected. Copy it and paste it into ${targetShell}.`;
    }
  });

  return {
    activate() {
      if (Date.now() >= expiresAt) void loadCommand();
    },
  };
}

function bindPiOutput(dialog, trigger) {
  const summaryEl = document.getElementById("output-camera-active-summary");
  const summaryTextEl = document.getElementById("output-camera-active-summary-text");
  const tabButtons = [...dialog.querySelectorAll("[data-output-tab]")];
  const tabPanels = new Map(tabButtons.map(btn => [btn.dataset.outputTab, document.getElementById(btn.getAttribute("aria-controls"))]));

  const find = document.getElementById("pi-output-find");
  const options = document.getElementById("pi-output-device-options");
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

  async function refreshCameraSummary() {
    try {
      const res = await fetch("/api/camera/status", { cache: "no-store", signal: AbortSignal.timeout(2500) });
      const camStatus = res.ok ? await res.json() : null;
      const summary = formatOutputCameraSummary(camStatus);
      if (summaryEl) summaryEl.dataset.state = summary.state;
      if (summaryTextEl) summaryTextEl.textContent = summary.text;
      localSetup.syncStatus(camStatus);
      return camStatus;
    } catch {
      if (summaryEl) summaryEl.dataset.state = "idle";
      if (summaryTextEl) summaryTextEl.textContent = "Choose how your projector output and board camera are connected.";
      return null;
    }
  }

  const localSetup = bindLocalCameraSetup({ onPaired: refreshCameraSummary });
  const manualSetup = bindManualCameraSetup();

  function selectTab(tabName, { triggerAuto = true } = {}) {
    activeTab = tabPanels.has(tabName) ? tabName : "local";
    for (const btn of tabButtons) {
      const isSelected = btn.dataset.outputTab === activeTab;
      btn.setAttribute("aria-selected", String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
      const panel = tabPanels.get(btn.dataset.outputTab);
      if (panel) panel.hidden = !isSelected;
    }
    if (!triggerAuto) return;
    if (activeTab === "ssh" && !sshScannedInSession && !busy) {
      sshScannedInSession = true;
      void act(() => search(true));
    } else if (activeTab === "manual") {
      manualSetup.activate();
    }
  }

  for (const btn of tabButtons) {
    btn.addEventListener("click", () => selectTab(btn.dataset.outputTab));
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
      selectTab(target.dataset.outputTab);
      target.focus();
    });
  }

  async function request(data, timeout = 6500) {
    const response = await fetch("/api/camera/pi-output", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data), signal: AbortSignal.timeout(timeout),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.error || `Output & camera request failed (${response.status}).`);
    return result;
  }

  async function act(callback) {
    if (busy) return;
    busy = true;
    const controls = [find, device.querySelector("button"), discovered.querySelector("button"), list, submit, refresh, repairCamera, restart, repairAudio].filter(Boolean);
    for (const control of controls) control.disabled = true;
    try { await callback(); }
    catch (error) {
      status.textContent = error.name === "TimeoutError" ? "The remote host took too long to respond. Try again." : error.message;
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
    identity.textContent = result.trusted ? `Linux output host at ${value}` : `First connection to ${value} · ${result.fingerprint}`;
    submit.textContent = action === "repair-audio" ? "Repair audio"
      : action === "heal-camera" ? "Repair camera"
      : action === "refresh" ? "Refresh browser"
      : action === "restart" ? "Restart host"
      : result.trusted ? "Start fullscreen" : "Trust device and start fullscreen";
    options.open = false;
    login.hidden = false;
    status.textContent = "";
    (result.username ? password : username).focus();
  }

  async function launch(action, fields) {
    const repairing = action === "repair-audio";
    const healingCamera = action === "heal-camera";
    const restarting = action === "restart";
    status.textContent = repairing ? "Reopening HDMI audio on the remote host. This can take two minutes."
      : healingCamera ? "Resetting USB camera and reopening browser on the remote host…"
      : restarting ? "Restarting the remote host…"
      : action === "refresh" ? "Refreshing the browser on the remote host…" : "Starting fullscreen output on the remote host…";
    const response = await request({ action, ...fields }, repairing ? 165000 : healingCamera ? 110000 : 30000);
    selected = { address: response.address, fingerprint: fields.fingerprint, trusted: true,
      username: fields.username ?? selected?.username, autoStart: response.autoStart };
    login.hidden = true;
    refresh.hidden = false;
    if (repairCamera) repairCamera.hidden = false;
    if (restart) restart.hidden = false;
    repairAudio.hidden = false;
    const name = response.hostname ? `${response.hostname} · ` : "";
    if (restarting) {
      status.textContent = `${name}Host is restarting (${response.address}). Wait ~30–60 seconds for it to boot back up.`;
      return;
    }
    const output = repairing
      ? response.repair === "ready" && response.audio?.status === "ready"
        ? "HDMI audio restarted and browser reopened" : "Browser reopened. HDMI audio could not be fully reset."
      : healingCamera
        ? (response.camera?.status === "healed" || response.camera?.status === "ready")
          ? "USB camera healed and browser reopened"
          : response.camera?.device === "no-sudo"
            ? "Browser reopened. USB hardware reset requires passwordless sudo on the host."
            : `Browser reopened. USB camera still not detected${response.camera?.device && response.camera.device !== "no-usb-camera" ? ` (${response.camera.device})` : " — check cable/power"}.`
      : action === "refresh" ? "Browser refreshed" : "Fullscreen output running";
    const display = response.display === "default" ? ` · ${response.address}`
      : response.display ? ` on ${response.display} · ${response.address}`
      : ". Turn on the projector and refresh the browser to enable display output.";
    const audio = response.audio?.status === "ready" ? " · HDMI audio configured"
      : response.audio?.status === "default" ? " · System audio"
      : response.audio?.status === "unavailable" ? " · No HDMI audio output found" : "";
    const camera = healingCamera ? ""
      : response.camera?.status === "healed" ? " · Board camera healed"
      : response.camera?.status === "ready" ? " · Board camera ready"
      : response.camera?.status === "unavailable" ? " · Board camera not found on USB"
      : response.camera === null ? " · Click Repair camera once to install USB camera auto-healing" : "";
    status.textContent = name + output + display + audio + camera;
    void refreshCameraSummary();
  }

  async function identify(value, known) {
    clearIdentity();
    status.textContent = "Reading the host’s SSH identity…";
    const result = known?.trusted ? known : await request({ action: "identify", address: value });
    if (result.autoStart) {
      try {
        await launch("start", { address: value, fingerprint: result.fingerprint, username: result.username });
        return;
      } catch (error) {
        showLogin(value, result);
        status.textContent = `${error.message} Sign in to set up automatic launch again.`;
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
        status.textContent = `${error.message} Sign in to update the launcher and try again.`;
      }
    });
  }

  refresh.addEventListener("click", () => runForSelected("refresh"));
  repairCamera?.addEventListener("click", () => runForSelected("heal-camera"));
  restart?.addEventListener("click", () => runForSelected("restart"));
  repairAudio.addEventListener("click", () => runForSelected("repair-audio"));

  let choices = [];
  async function search(reopen = false) {
    clearIdentity();
    discovered.hidden = true;
    status.textContent = "Looking for Raspberry Pi / Linux PCs on the local network…";
    const result = await request({ action: "find" }, 23000).catch(error => {
      options.open = true;
      throw error;
    });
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
    if (otherDevices.length) groups.push(optionGroup("Other SSH devices", otherDevices));
    list.replaceChildren(...groups);
    discovered.hidden = !choices.length;
    const paired = choices.filter(item => item.autoStart);
    if (reopen && paired.length === 1) {
      await identify(paired[0].address, paired[0]);
    } else if (!choices.length) {
      options.open = true;
      status.textContent = "No SSH device found. Enter an IPv4 address below, or switch to This PC / Manual / Windows.";
      address.focus();
    } else {
      status.textContent = pis.length ? "Select the Raspberry Pi or Linux PC connected to the projector."
        : "Select the Linux output host from the SSH devices found.";
      list.focus();
    }
  }

  trigger.addEventListener("click", () => {
    sshScannedInSession = false;
    dialog.showModal();
    void (async () => {
      const camStatus = await refreshCameraSummary();
      const initialTab = chooseInitialOutputTab(camStatus);
      selectTab(initialTab, { triggerAuto: true });
    })();
  });
  find.addEventListener("click", () => {
    sshScannedInSession = true;
    void act(() => search());
  });
  discovered.addEventListener("submit", event => {
    event.preventDefault();
    const choice = choices.find(item => item.address === list.value);
    if (choice) void act(() => identify(choice.address, choice));
  });
  device.addEventListener("submit", event => {
    event.preventDefault();
    const value = address.value.trim();
    if (!value) {
      status.textContent = "Enter the host’s IPv4 address.";
      address.focus();
      return;
    }
    void act(() => identify(value));
  });
  address.addEventListener("input", clearIdentity);
  login.addEventListener("submit", event => {
    event.preventDefault();
    if (busy) return;
    if (!selected) {
      status.textContent = "Select a host before signing in.";
      options.open = true;
      return;
    }
    const user = username.value.trim();
    if (!/^[a-z0-9_][a-z0-9_.-]{0,31}$/i.test(user)) {
      status.textContent = "Enter the SSH user name.";
      username.focus();
      return;
    }
    if (!password.value) {
      status.textContent = "Enter the SSH password.";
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
  dialog.addEventListener("close", () => { password.value = ""; });
  trigger.hidden = false;
}

if (typeof window !== "undefined" && typeof document !== "undefined" &&
    location.pathname.replace(/\/$/, "") !== "/ssr" && document.body?.dataset?.outputRole !== "final-output") {
  const dialog = document.getElementById("pi-output-dialog");
  const trigger = document.getElementById("pi-output-open");
  if (dialog && trigger) {
    bindPiOutput(dialog, trigger);
  }
}
