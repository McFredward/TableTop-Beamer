import { existsSync, mkdirSync, openSync, closeSync, readFileSync, readSync, renameSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";

const DEFAULT_MAX_SERVER_LINES = 1500;
const DEFAULT_MAX_CLIENT_LOGS = 500;
const DEFAULT_MAX_TAIL_BYTES = 512 * 1024;
const DEFAULT_LIVE_LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const MAX_LINE_CHARS = 4000;

const VALID_SOURCES = new Set(["dashboard", "output", "ssr", "client"]);
const VALID_LEVELS = new Set(["error", "warn", "info"]);

/**
 * Redacts API keys, tokens, passwords, bearer credentials, and local usernames
 * from log lines before exporting diagnostic bundles.
 */
export function redactSensitiveText(input) {
  if (typeof input !== "string" || !input) return "";
  let out = input;

  // Authorization headers & Bearer tokens
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
  out = out.replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]");

  // Known provider API keys & personal access tokens
  out = out.replace(/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_API_KEY]");
  out = out.replace(/\bhf_[A-Za-z0-9]{16,}\b/g, "[REDACTED_HF_TOKEN]");
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED_GH_TOKEN]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GH_TOKEN]");

  // JSON / key=value secret assignments
  out = out.replace(
    /("(?:api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|hf[_-]?token|password|passwd|ssh[_-]?password|secret|authorization|cookie|set-cookie)"\s*:\s*")([^"\r\n]*)(")/gi,
    (_m, pre, val, suf) => (val ? `${pre}[REDACTED]${suf}` : `${pre}${suf}`),
  );
  out = out.replace(
    /(\b(?:api[_-]?key|apikey|hf[_-]?token|access[_-]?token|refresh[_-]?token|password|passwd|ssh[_-]?password|client[_-]?secret)\s*[=:]\s*)([^\s,;'"`\]}]+)/gi,
    "$1[REDACTED]",
  );

  // URL embedded credentials (http://user:pass@host)
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1$2:[REDACTED]@");

  // sshpass -p <password>
  out = out.replace(/(\bsshpass\s+-p\s+)(?:'[^']*'|"[^"]*"|\S+)/gi, "$1[REDACTED]");

  // Local OS user names in file paths
  out = out.replace(/([A-Za-z]:\\Users\\)([^\\/\r\n\s"']+)/g, "$1<user>");
  out = out.replace(/([A-Za-z]:\/Users\/)([^\\/\r\n\s"']+)/g, "$1<user>");
  out = out.replace(/(\/(?:home|Users)\/)([^\\/\r\n\s"':]+)/g, "$1<user>");

  return out;
}

export function sanitizeForJson(value, depth = 0) {
  if (depth > 8) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(item => sanitizeForJson(item, depth + 1));
  if (typeof value === "object") {
    const result = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(?:api[_-]?key|token|password|passwd|secret|credential|authorization|cookie)/i.test(k) && typeof v === "string" && v.length > 0) {
        result[k] = "[REDACTED]";
      } else {
        result[k] = sanitizeForJson(v, depth + 1);
      }
    }
    return result;
  }
  return redactSensitiveText(String(value));
}

export function readTailText(filePath, { maxBytes = DEFAULT_MAX_TAIL_BYTES, maxLines = 0 } = {}) {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size <= 0) return null;
    const readSize = Math.min(st.size, maxBytes);
    const startOffset = Math.max(0, st.size - readSize);
    const buf = Buffer.alloc(readSize);
    const fd = openSync(filePath, "r");
    try {
      readSync(fd, buf, 0, readSize, startOffset);
    } finally {
      closeSync(fd);
    }
    let text = buf.toString("utf8");
    const truncated = startOffset > 0;
    if (truncated) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0 && firstNewline < 4096) {
        text = text.slice(firstNewline + 1);
      }
    }
    if (maxLines > 0) {
      const hasTrailingNewline = text.endsWith("\n");
      const rawLines = (hasTrailingNewline ? text.slice(0, -1) : text).split(/\r?\n/);
      if (rawLines.length > maxLines) {
        text = `${rawLines.slice(-maxLines).join("\n")}${hasTrailingNewline ? "\n" : ""}`;
      }
    }
    const header = truncated
      ? `[tt-beamer diagnostics: showing tail of ${path.basename(filePath)} (${readSize} of ${st.size} bytes)]\n`
      : "";
    return {
      text: `${header}${text}`,
      totalBytes: st.size,
      includedBytes: Buffer.byteLength(text, "utf8"),
      truncated,
      mtime: st.mtime.toISOString(),
    };
  } catch {
    return null;
  }
}

export function rotateLogFileIfOversized(filePath, maxBytes = DEFAULT_LIVE_LOG_ROTATE_BYTES) {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size <= maxBytes) return false;
    const dir = path.dirname(filePath);
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    const backupPath = path.join(dir, `${base}.previous${ext}`);
    mkdirSync(dir, { recursive: true });
    renameSync(filePath, backupPath);
    return true;
  } catch {
    return false;
  }
}

function clipString(value, maxLen) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

function formatBundleTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

export function createDiagnosticCollector({
  rootDir,
  liveLogPath,
  appVersion = "0.0.0",
  maxServerLines = DEFAULT_MAX_SERVER_LINES,
  maxClientLogs = DEFAULT_MAX_CLIENT_LOGS,
  now = () => new Date(),
} = {}) {
  const serverLines = [];
  const clientLogs = [];
  let consoleInstalled = false;
  let lastClientSig = "";
  let lastClientAt = 0;

  function pushServerLine(level, args) {
    const formatted = args.map(arg => (typeof arg === "string" ? arg : util.inspect(arg, { depth: 3, breakLength: 160 }))).join(" ");
    const clipped = formatted.length > MAX_LINE_CHARS ? `${formatted.slice(0, MAX_LINE_CHARS - 1)}…` : formatted;
    const entry = `${now().toISOString()} [${level.toUpperCase()}] ${clipped}`;
    serverLines.push(entry);
    if (serverLines.length > maxServerLines) {
      serverLines.splice(0, serverLines.length - maxServerLines);
    }
  }

  function installConsoleCapture(targetConsole = console) {
    if (consoleInstalled) return;
    consoleInstalled = true;
    for (const method of ["log", "info", "warn", "error"]) {
      const original = targetConsole[method];
      if (typeof original !== "function") continue;
      targetConsole[method] = (...args) => {
        try { pushServerLine(method, args); } catch {}
        return original.apply(targetConsole, args);
      };
    }
    process.on("uncaughtExceptionMonitor", (err) => {
      pushServerLine("fatal", ["uncaughtException:", err?.stack || err?.message || String(err)]);
    });
    process.on("unhandledRejection", (reason) => {
      pushServerLine("error", ["unhandledRejection:", reason?.stack || reason?.message || String(reason)]);
    });
  }

  function recordClientEntries(rawEntries, { userAgent = "" } = {}) {
    const list = Array.isArray(rawEntries) ? rawEntries.slice(0, 40) : [rawEntries];
    let accepted = 0;
    const ua = clipString(userAgent, 200);
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const message = clipString(typeof raw.message === "string" ? raw.message : String(raw.message ?? ""), 2000);
      if (!message) continue;
      const source = VALID_SOURCES.has(raw.source) ? raw.source : "client";
      const level = VALID_LEVELS.has(raw.level) ? raw.level : "error";
      const stack = clipString(typeof raw.stack === "string" ? raw.stack : "", 4000);
      const url = clipString(typeof raw.url === "string" ? raw.url : "", 256);
      const clientTs = clipString(typeof raw.ts === "string" ? raw.ts : "", 40);
      const nowMs = now().getTime();
      const sig = `${source}|${level}|${message.slice(0, 200)}`;
      if (sig === lastClientSig && nowMs - lastClientAt < 2000 && clientLogs.length > 0) {
        const last = clientLogs[clientLogs.length - 1];
        last.repeatCount = (last.repeatCount || 1) + 1;
        last.lastSeenAt = now().toISOString();
        lastClientAt = nowMs;
        accepted++;
        continue;
      }
      lastClientSig = sig;
      lastClientAt = nowMs;
      clientLogs.push({
        ts: now().toISOString(),
        ...(clientTs ? { clientTs } : {}),
        source,
        level,
        message,
        ...(stack ? { stack } : {}),
        ...(url ? { url } : {}),
        ...(ua ? { userAgent: ua } : {}),
      });
      if (clientLogs.length > maxClientLogs) {
        clientLogs.splice(0, clientLogs.length - maxClientLogs);
      }
      accepted++;
    }
    return accepted;
  }

  function discoverLogFiles() {
    const candidates = [
      { archiveName: "start.log", filePath: path.join(rootDir, "start.log") },
      { archiveName: "start.log.err", filePath: path.join(rootDir, "start.log.err") },
      { archiveName: "start.previous.log", filePath: path.join(rootDir, "logs", "start.previous.log") },
      { archiveName: "start.previous.log.err", filePath: path.join(rootDir, "logs", "start.previous.log.err") },
    ];
    return candidates.filter(item => {
      try {
        const st = statSync(item.filePath, { throwIfNoEntry: false });
        return Boolean(st?.isFile() && st.size > 0);
      } catch {
        return false;
      }
    });
  }

  function summary() {
    const files = discoverLogFiles().map(item => item.archiveName);
    const hasLiveLog = Boolean(liveLogPath && existsSync(liveLogPath));
    const browserErrors = clientLogs.filter(entry => entry.level === "error").length;
    const browserWarnings = clientLogs.filter(entry => entry.level === "warn").length;
    return {
      appVersion,
      serverLineCount: serverLines.length,
      clientLogCount: clientLogs.length,
      browserErrorCount: browserErrors,
      browserWarningCount: browserWarnings,
      hasPreviousSessionLog: files.includes("start.previous.log") || files.includes("start.previous.log.err"),
      availableFiles: [...files, ...(hasLiveLog ? ["live-sync.tail.jsonl"] : [])],
    };
  }

  function buildBundle({ buildZip, getSystemSnapshot } = {}) {
    if (typeof buildZip !== "function") {
      throw new Error("buildZip function is required");
    }
    const createdAt = now();
    const filename = `tt-beamer-diagnostics-v${String(appVersion).replace(/[^a-zA-Z0-9._-]/g, "_")}-${formatBundleTimestamp(createdAt)}.zip`;
    const entries = [];
    const includedFiles = [];

    const addTextEntry = (archiveName, text) => {
      const redacted = redactSensitiveText(text);
      entries.push({ path: archiveName, data: Buffer.from(redacted, "utf8"), store: false });
      includedFiles.push(archiveName);
    };

    // 1. System & runtime snapshot
    const runtimeSnapshot = typeof getSystemSnapshot === "function" ? getSystemSnapshot() : {};
    const systemSummary = sanitizeForJson({
      generatedAt: createdAt.toISOString(),
      appVersion,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      osType: os.type(),
      cpuCount: os.cpus()?.length || 0,
      totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
      freeMemoryMb: Math.round(os.freemem() / (1024 * 1024)),
      uptimeSec: Math.round(process.uptime()),
      diagnosticsSummary: summary(),
      ...runtimeSnapshot,
    });
    entries.push({
      path: "system-summary.json",
      data: Buffer.from(`${JSON.stringify(systemSummary, null, 2)}\n`, "utf8"),
      store: false,
    });
    includedFiles.push("system-summary.json");

    // 2. In-memory captured server console buffer
    if (serverLines.length > 0) {
      addTextEntry("server-console-buffer.log", `${serverLines.join("\n")}\n`);
    }

    // 3. Browser errors & warnings ring buffer
    if (clientLogs.length > 0) {
      const jsonl = clientLogs.map(entry => JSON.stringify(sanitizeForJson(entry))).join("\n");
      addTextEntry("client-browser-errors.jsonl", `${jsonl}\n`);
    }

    // 4. Current & previous session start logs
    for (const file of discoverLogFiles()) {
      const tail = readTailText(file.filePath, { maxBytes: DEFAULT_MAX_TAIL_BYTES });
      if (tail?.text) {
        addTextEntry(file.archiveName, tail.text);
      }
    }

    // 5. Tail of live-sync.jsonl (max 1000 lines / 512 KB)
    if (liveLogPath) {
      const liveTail = readTailText(liveLogPath, { maxBytes: DEFAULT_MAX_TAIL_BYTES, maxLines: 1000 });
      if (liveTail?.text) {
        addTextEntry("live-sync.tail.jsonl", liveTail.text);
      }
    }

    // 6. Sanitized .vision/settings.json if present
    const visionSettingsPath = path.join(rootDir, ".vision", "settings.json");
    if (existsSync(visionSettingsPath)) {
      try {
        const parsed = JSON.parse(readFileSync(visionSettingsPath, "utf8").replace(/^\uFEFF/, ""));
        entries.push({
          path: "vision-settings.json",
          data: Buffer.from(`${JSON.stringify(sanitizeForJson(parsed), null, 2)}\n`, "utf8"),
          store: false,
        });
        includedFiles.push("vision-settings.json");
      } catch {
        // Skip unreadable vision settings
      }
    }

    // 7. Human-readable README inside the archive
    const readmeText = [
      "TableTop Beamer Diagnostic Log Bundle",
      "=====================================",
      `Generated: ${createdAt.toISOString()}`,
      `Version:   v${appVersion}`,
      "",
      "How to use:",
      "Attach this .zip file directly to your GitHub issue at:",
      "https://github.com/McFredward/TableTop-Beamer/issues",
      "",
      "Privacy:",
      "API keys, HuggingFace/GitHub tokens, Bearer headers, passwords, and",
      "local OS user folder names were automatically redacted before export.",
      "Please still glance over custom prompts or file names if concerned.",
      "",
      "Included files:",
      ...includedFiles.map(name => `  - ${name}`),
      "",
    ].join("\n");
    entries.unshift({
      path: "README.txt",
      data: Buffer.from(readmeText, "utf8"),
      store: false,
    });

    const zipBuffer = buildZip(entries);
    return { filename, zipBuffer, files: ["README.txt", ...includedFiles] };
  }

  return {
    installConsoleCapture,
    pushServerLine,
    recordClientEntries,
    summary,
    buildBundle,
    getServerLines: () => [...serverLines],
    getClientLogs: () => [...clientLogs],
  };
}
