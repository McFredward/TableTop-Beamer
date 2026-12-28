import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";

const CODE_LIFETIME_MS = 5 * 60 * 1000;
const VALID_MODES = new Set(["local", "ssh", "manual"]);

function normalizePairingAddress(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "::1") return "127.0.0.1";
  const stripped = trimmed.replace(/^::ffff:/i, "");
  return isIPv4(stripped) ? stripped : null;
}

function normalizeOutputMode(raw, address = null) {
  if (typeof raw === "string" && VALID_MODES.has(raw)) return raw;
  if (address === "127.0.0.1") return "local";
  if (address) return "ssh";
  return null;
}

export function readPairedCameraConfig(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const address = normalizePairingAddress(parsed?.address);
    const mode = normalizeOutputMode(parsed?.mode, address);
    return { address, mode };
  } catch {
    return { address: null, mode: null };
  }
}

export function readPairedCameraAddress(file) {
  return readPairedCameraConfig(file).address;
}

export function createCameraPairing({ file, setAddress, lifetimeMs = CODE_LIFETIME_MS }) {
  let invitation;
  let saveQueue = Promise.resolve();
  const initial = readPairedCameraConfig(file);
  let currentAddress = initial.address;
  let currentMode = initial.mode;

  function savePairedState({ address, mode }, accepted = null) {
    const task = saveQueue.then(async () => {
      if (accepted !== null && invitation !== accepted) return 403;
      const temporaryFile = `${file}.${randomBytes(8).toString("hex")}.tmp`;
      const payload = mode ? { address, mode } : { address };
      try {
        await writeFile(temporaryFile, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600, flag: "wx" });
        await rename(temporaryFile, file);
        if (accepted === null || invitation === accepted) invitation = null;
        currentAddress = address;
        currentMode = mode;
        setAddress(address);
        return 204;
      } catch (error) {
        await unlink(temporaryFile).catch(() => {});
        console.warn("[camera-pairing] could not save camera address:", error.message);
        return 500;
      }
    });
    saveQueue = task.catch(() => {});
    return task;
  }

  return {
    issue() {
      const secret = randomBytes(16);
      const expiresAt = Date.now() + lifetimeMs;
      invitation = { secret, deadline: performance.now() + lifetimeMs };
      return { token: secret.toString("hex"), expiresAt };
    },

    async accept(remoteAddress, token) {
      const address = normalizePairingAddress(remoteAddress);
      if (!address || typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token) ||
          !invitation || performance.now() >= invitation.deadline ||
          !timingSafeEqual(invitation.secret, Buffer.from(token, "hex"))) return 403;
      const nextMode = address === "127.0.0.1"
        ? "local"
        : (currentMode === "manual" ? "manual" : "ssh");
      return savePairedState({ address, mode: nextMode }, invitation);
    },

    async pairLocal() {
      return savePairedState({ address: "127.0.0.1", mode: "local" });
    },

    async setMode(mode, { address = null } = {}) {
      if (!VALID_MODES.has(mode)) return 400;
      if (mode === "local") {
        return savePairedState({ address: "127.0.0.1", mode: "local" });
      }
      const normalized = normalizePairingAddress(address);
      const nextAddress = normalized && normalized !== "127.0.0.1" ? normalized : null;
      return savePairedState({ address: nextAddress, mode });
    },

    getMode() {
      return currentMode;
    },

    getAddress() {
      return currentAddress;
    },
  };
}
