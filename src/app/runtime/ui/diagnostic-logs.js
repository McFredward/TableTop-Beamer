const IMPORTANT_WARN_PATTERN = /\[(?:58|live-sync|pi-output|camera|xeno-ai|platform|vision|ssr|audio|output)\]|webrtc|failed|error|timeout|disconnect|abort/i;
const FLUSH_INTERVAL_MS = 2000;
const MAX_QUEUE = 40;

let captureInstalled = false;
let pendingQueue = [];
let flushTimer = null;
let flushing = false;

function formatArg(arg) {
  if (arg instanceof Error) {
    return arg.stack || `${arg.name}: ${arg.message}`;
  }
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function currentPathUrl() {
  try {
    return `${window.location.pathname}${window.location.search}`.slice(0, 256);
  } catch {
    return "";
  }
}

function enqueue(entry) {
  pendingQueue.push(entry);
  if (pendingQueue.length > MAX_QUEUE) {
    pendingQueue.splice(0, pendingQueue.length - MAX_QUEUE);
  }
  if (!flushTimer) {
    flushTimer = window.setTimeout(() => {
      flushTimer = null;
      void flushQueue();
    }, FLUSH_INTERVAL_MS);
  }
}

async function flushQueue({ useBeacon = false } = {}) {
  if (flushing || !pendingQueue.length) return;
  const batch = pendingQueue.splice(0, MAX_QUEUE);
  const body = JSON.stringify({ entries: batch });
  if (useBeacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    try {
      const blob = new Blob([body], { type: "application/json" });
      navigator.sendBeacon("/api/diagnostics/client-log", blob);
      return;
    } catch {
      // Fall through to fetch
    }
  }
  flushing = true;
  try {
    await fetch("/api/diagnostics/client-log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: useBeacon,
    });
  } catch {
    // Ignore transient network outages — diagnostics must never disrupt play.
  } finally {
    flushing = false;
    if (pendingQueue.length && !flushTimer) {
      flushTimer = window.setTimeout(() => {
        flushTimer = null;
        void flushQueue();
      }, FLUSH_INTERVAL_MS);
    }
  }
}

export function installClientDiagnosticCapture({ source } = {}) {
  if (typeof window === "undefined" || captureInstalled) return;
  captureInstalled = true;
  const resolvedSource = source
    || (window.location.pathname.replace(/\/$/, "") === "/ssr"
      ? "ssr"
      : (document.body?.dataset?.outputRole === "final-output" || window.location.pathname.startsWith("/output")
        ? "output"
        : "dashboard"));

  window.addEventListener("error", (event) => {
    const msg = event?.error?.message || event?.message || "Uncaught error";
    const stack = event?.error?.stack || (event?.filename ? `${event.filename}:${event.lineno || 0}:${event.colno || 0}` : "");
    enqueue({
      ts: new Date().toISOString(),
      source: resolvedSource,
      level: "error",
      message: String(msg).slice(0, 2000),
      ...(stack ? { stack: String(stack).slice(0, 4000) } : {}),
      url: currentPathUrl(),
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event?.reason;
    const msg = reason instanceof Error ? reason.message : formatArg(reason ?? "Unhandled promise rejection");
    const stack = reason instanceof Error ? (reason.stack || "") : "";
    enqueue({
      ts: new Date().toISOString(),
      source: resolvedSource,
      level: "error",
      message: `UnhandledRejection: ${String(msg)}`.slice(0, 2000),
      ...(stack ? { stack: String(stack).slice(0, 4000) } : {}),
      url: currentPathUrl(),
    });
  });

  const origError = console.error;
  if (typeof origError === "function") {
    console.error = (...args) => {
      try {
        const msg = args.map(formatArg).join(" ");
        if (msg && !msg.includes("/api/diagnostics/client-log")) {
          enqueue({
            ts: new Date().toISOString(),
            source: resolvedSource,
            level: "error",
            message: msg.slice(0, 2000),
            url: currentPathUrl(),
          });
        }
      } catch {}
      return origError.apply(console, args);
    };
  }

  const origWarn = console.warn;
  if (typeof origWarn === "function") {
    console.warn = (...args) => {
      try {
        const msg = args.map(formatArg).join(" ");
        if (msg && IMPORTANT_WARN_PATTERN.test(msg)) {
          enqueue({
            ts: new Date().toISOString(),
            source: resolvedSource,
            level: "warn",
            message: msg.slice(0, 2000),
            url: currentPathUrl(),
          });
        }
      } catch {}
      return origWarn.apply(console, args);
    };
  }

  window.addEventListener("pagehide", () => {
    void flushQueue({ useBeacon: true });
  });
}

function parseFilenameFromHeader(headerValue) {
  if (!headerValue) return "";
  const match = /filename="([^"]+)"/i.exec(headerValue);
  return match ? match[1] : "";
}

async function refreshDiagnosticsSummary() {
  const summaryEl = document.getElementById("diagnostic-logs-summary");
  if (!summaryEl) return;
  try {
    const res = await fetch("/api/diagnostics/summary", { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.summary) return;
    const s = data.summary;
    const parts = [
      `${s.serverLineCount} server log lines`,
      `${s.browserErrorCount} browser errors`,
    ];
    if (s.hasPreviousSessionLog) parts.push("previous session log saved");
    summaryEl.textContent = `Ready: ${parts.join(" · ")}`;
  } catch {
    // Keep existing text if server is momentarily unreachable
  }
}

function bindDiagnosticsUi() {
  const btn = document.getElementById("download-diagnostic-logs-btn");
  const statusEl = document.getElementById("diagnostic-logs-summary");
  if (!btn || btn.dataset.boundDiagnostics) return;
  btn.dataset.boundDiagnostics = "1";

  btn.addEventListener("click", async () => {
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Preparing logs…";
    if (statusEl) statusEl.textContent = "Flushing browser logs and building archive…";
    try {
      await flushQueue();
      const res = await fetch("/api/diagnostics/bundle", { cache: "no-store" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.error || `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const filename = parseFilenameFromHeader(res.headers.get("Content-Disposition"))
        || "tt-beamer-diagnostics.zip";
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
      if (statusEl) {
        const kb = Math.max(1, Math.round(blob.size / 1024));
        statusEl.textContent = `Downloaded ${filename} (${kb} KB). Attach this file to your GitHub issue.`;
      }
    } catch (err) {
      if (statusEl) {
        statusEl.textContent = `Could not download logs: ${err?.message || "unknown error"}`;
      }
    } finally {
      btn.disabled = false;
      btn.textContent = originalLabel;
    }
  });

  document.getElementById("settings-subtab-system")?.addEventListener("click", () => {
    void refreshDiagnosticsSummary();
  });
  document.getElementById("open-settings-view")?.addEventListener("click", () => {
    void refreshDiagnosticsSummary();
  });
  void refreshDiagnosticsSummary();
}

if (typeof window !== "undefined") {
  installClientDiagnosticCapture();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindDiagnosticsUi);
  } else {
    bindDiagnosticsUi();
  }
}
