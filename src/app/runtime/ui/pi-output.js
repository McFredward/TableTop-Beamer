function localOutputUrl() {
  const host = location.hostname;
  if (["localhost", "127.0.0.1", "[::1]"].includes(host)) {
    return `${location.origin}/output/`;
  }
  const port = location.port ? `:${location.port}` : "";
  return `http://localhost${port}/output/`;
}

function bindLocalCameraSetup() {
  const enableBtn = document.getElementById("camera-local-enable");
  const openOutputBtn = document.getElementById("camera-local-open-output");
  const status = document.getElementById("camera-local-status");
  if (!enableBtn || !openOutputBtn || !status) return;
  let busy = false;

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
}

function bindCameraSetup() {
  const details = document.getElementById("camera-setup-manual");
  const row = document.getElementById("camera-setup-command-row");
  const platform = document.getElementById("camera-setup-platform");
  const commandLabel = document.getElementById("camera-setup-command-label");
  const command = document.getElementById("camera-setup-command");
  const status = document.getElementById("camera-setup-status");
  const copy = document.getElementById("camera-setup-copy");
  const renew = document.getElementById("camera-setup-renew");
  let expiresAt = 0;
  let lastInvite = null;
  let loading = false;

  function renderCommand() {
    if (!lastInvite) return;
    const { origin, token } = lastInvite;
    const isWindows = platform?.value === "windows";
    if (isWindows) {
      if (commandLabel) commandLabel.textContent = "Command to run in Windows PowerShell";
      command.value = `iwr -UseBasicParsing '${origin}/scripts/setup-windows-output.ps1' -OutFile "$env:TEMP\\tt-beamer-win-setup.ps1"; powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\tt-beamer-win-setup.ps1" '${origin}' '${token}'`;
      status.textContent = "Run in Windows PowerShell within five minutes. In Chrome or Edge, choose Allow while visiting the site. Output switches to fullscreen when the first image arrives.";
    } else {
      if (commandLabel) commandLabel.textContent = "Command to run on the Raspberry Pi / Linux host";
      const installer = '"$HOME/tt-beamer-pi-setup.sh"';
      command.value = `curl -fsS '${origin}/scripts/setup-pi-output.sh' -o ${installer} && bash ${installer} '${origin}' '${token}'`;
      status.textContent = "Run the command within five minutes. In Chromium or Chrome, choose Allow while visiting the site. Output opens in fullscreen when the first image arrives.";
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
      status.textContent = error.message || "Camera setup is unavailable. Close and reopen the setup to try again.";
    } finally {
      loading = false;
    }
  }

  platform?.addEventListener("change", renderCommand);
  details.addEventListener("toggle", () => {
    if (details.open && Date.now() >= expiresAt) void loadCommand();
  });
  renew.addEventListener("click", loadCommand);
  copy.addEventListener("click", async () => {
    if (Date.now() >= expiresAt) await loadCommand();
    if (row.hidden) return;
    const targetShell = platform?.value === "windows" ? "Windows PowerShell" : "terminal";
    try {
      await navigator.clipboard.writeText(command.value);
      status.textContent = `Copied. Paste the command into ${targetShell} and allow camera access in the browser.`;
    } catch {
      command.focus();
      command.select();
      status.textContent = `The command is selected. Copy it and paste it into ${targetShell}.`;
    }
  });
}

function bindPiOutput(dialog, trigger) {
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
      status.textContent = error.name === "TimeoutError" ? "The Pi took too long to respond. Try again." : error.message;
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
    identity.textContent = result.trusted ? `Raspberry Pi at ${value}` : `First connection to ${value} · ${result.fingerprint}`;
    submit.textContent = action === "repair-audio" ? "Repair audio"
      : action === "heal-camera" ? "Repair camera"
      : action === "refresh" ? "Refresh browser"
      : action === "restart" ? "Restart Pi"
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
    status.textContent = repairing ? "Reopening HDMI audio on the Pi. This can take two minutes."
      : healingCamera ? "Resetting USB camera and reopening browser on the Pi…"
      : restarting ? "Restarting the Raspberry Pi…"
      : action === "refresh" ? "Refreshing the browser on the Pi…" : "Starting fullscreen output on the Pi…";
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
      status.textContent = `${name}Raspberry Pi is restarting (${response.address}). Wait ~30–60 seconds for it to boot back up.`;
      return;
    }
    const output = repairing
      ? response.repair === "ready" && response.audio?.status === "ready"
        ? "HDMI audio restarted and browser reopened" : "Browser reopened. HDMI audio could not be fully reset."
      : healingCamera
        ? (response.camera?.status === "healed" || response.camera?.status === "ready")
          ? "USB camera healed and browser reopened"
          : response.camera?.device === "no-sudo"
            ? "Browser reopened. USB hardware reset requires passwordless sudo on the Pi."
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
      : response.camera === null ? " · Click Repair camera once to install USB camera auto-healing on the Pi" : "";
    status.textContent = name + output + display + audio + camera;
  }

  async function identify(value, known) {
    clearIdentity();
    status.textContent = "Reading the Pi’s SSH identity…";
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
    if (pis.length) groups.push(optionGroup("Raspberry Pi", pis));
    const otherDevices = choices.filter(item => !item.raspberry);
    if (otherDevices.length) groups.push(optionGroup("Other SSH devices", otherDevices));
    list.replaceChildren(...groups);
    discovered.hidden = !choices.length;
    const paired = pis.filter(item => item.autoStart);
    if (reopen && paired.length === 1) {
      await identify(paired[0].address, paired[0]);
    } else if (!choices.length) {
      options.open = true;
      status.textContent = "No SSH device found. Check that SSH is enabled, enter an IPv4 address, or use this PC below.";
      address.focus();
    } else {
      status.textContent = pis.length ? "Select the Raspberry Pi or Linux PC connected to the projector."
        : "Select the Linux output host from the SSH devices found.";
      list.focus();
    }
  }

  trigger.addEventListener("click", () => {
    dialog.showModal();
    void act(() => search(true));
  });
  find.addEventListener("click", () => void act(() => search()));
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

if (location.pathname.replace(/\/$/, "") !== "/ssr" && document.body.dataset.outputRole !== "final-output") {
  const dialog = document.getElementById("pi-output-dialog");
  const trigger = document.getElementById("pi-output-open");
  if (dialog && trigger) {
    bindPiOutput(dialog, trigger);
    bindLocalCameraSetup();
    bindCameraSetup();
  }
}
