const dialog = document.getElementById("app-update-dialog");
const statusLine = document.getElementById("app-update-status");
const progress = document.getElementById("app-update-progress");
const install = document.getElementById("app-update-install");
const later = document.getElementById("app-update-later");
const notes = document.getElementById("app-update-release");

let lastStatus;
let targetVersion;
let busy = false;
let dismissedBoot;
let pollTimer;
let attempts = 0;
const mib = value => (value / (1024 * 1024)).toFixed(1);

function present(message, active, status) {
  statusLine.textContent = message;
  progress.hidden = !active;
  later.disabled = active;
  install.hidden = active || !status?.canInstall;
  notes.hidden = active || !status?.release;
  if (status?.release) notes.href = status.release.url;
  if (!dialog.open) dialog.showModal();
}

function dismiss() {
  dismissedBoot = lastStatus?.bootId;
  if (dismissedBoot) sessionStorage.setItem("ttb-dismissed-update", dismissedBoot);
  dialog.close();
}

async function request(method = "GET") {
  const response = await fetch("/api/update", {
    method,
    cache: "no-store",
    signal: AbortSignal.timeout(3000),
    ...(method === "POST" && { headers: { "X-TTB-Update": "install" } }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Could not contact the update service.");
  return result;
}

function schedule(delay = 800) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, delay);
}

function showState(state) {
  const { phase, bootId, result, release, currentVersion } = state;
  if (targetVersion && lastStatus?.bootId !== bootId) {
    if (currentVersion === targetVersion) {
      progress.value = 100;
      present(`TT-Beamer ${currentVersion} is ready. Reloading the dashboard…`, true, state);
      setTimeout(() => location.reload(), 650);
      return;
    }
    if (phase === "checking") {
      schedule();
      return;
    }
    busy = false;
    targetVersion = undefined;
    present(result?.error || "TT-Beamer restarted with the previous version.", false, state);
  }
  lastStatus = state;
  if (phase === "downloading" || phase === "restarting") {
    targetVersion = release.version;
    busy = true;
    const percent = state.total > 0 ? Math.floor(100 * state.received / state.total) : state.percent;
    if (Number.isFinite(percent)) progress.value = percent;
    else progress.removeAttribute("value");
    const detail = state.total > 0 ? ` · ${mib(state.received)} / ${mib(state.total)} MB`
      : state.received > 0 ? ` · ${mib(state.received)} MB received`
        : Number.isFinite(percent) ? ` · ${percent}%` : "";
    if (phase === "restarting") progress.value = 100;
    present(phase === "downloading" ? `Downloading TT-Beamer ${targetVersion}${detail}`
      : "Download complete. Installing and restarting TT-Beamer…", true, state);
    schedule();
  } else if (phase === "failed" || result?.ok === false || phase === "available") {
    busy = false;
    targetVersion = undefined;
    if (dismissedBoot === bootId || sessionStorage.getItem("ttb-dismissed-update") === bootId) return;
    present(state.error || (result?.ok === false ? result.error : "") ||
      `TT-Beamer ${release.version} is available. You have ${currentVersion}.${state.reason ? ` ${state.reason}` : ""}`,
    false, state);
  } else if (phase === "checking") {
    schedule();
  }
}

async function poll() {
  try {
    showState(await request());
  } catch {
    // The launcher can spend some time reinstalling dependencies after the
    // old server has exited. Keep the dialog open until the new server returns.
    if (busy) {
      present("Waiting for TT-Beamer to restart…", true, lastStatus);
      schedule(1200);
    } else if (attempts++ < 4) schedule(1200);
  }
}

later.addEventListener("click", dismiss);
dialog.addEventListener("cancel", event => {
  event.preventDefault();
  if (!busy) dismiss();
});
install.addEventListener("click", async () => {
  if (busy) return;
  busy = true;
  clearTimeout(pollTimer);
  progress.removeAttribute("value");
  present("Preparing the download…", true, lastStatus);
  try {
    showState(await request("POST"));
  } catch (error) {
    busy = false;
    present(error.message, false, lastStatus);
  }
});
document.addEventListener("DOMContentLoaded", () => {
  const runtime = window.TT_BEAMER_RUNTIME_ENV;
  if (runtime?.resolveOutputRoleFromLocation() === "control" &&
      new URLSearchParams(location.search).get("ssr") !== "1") void poll();
}, { once: true });
