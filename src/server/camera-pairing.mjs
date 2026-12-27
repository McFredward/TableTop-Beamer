import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";

const CODE_LIFETIME_MS = 5 * 60 * 1000;

function normalizePairingAddress(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "::1") return "127.0.0.1";
  const stripped = trimmed.replace(/^::ffff:/i, "");
  return isIPv4(stripped) ? stripped : null;
}

export function readPairedCameraAddress(file) {
  try {
    const { address } = JSON.parse(readFileSync(file, "utf8"));
    return normalizePairingAddress(address);
  } catch {
    return null;
  }
}

export function createCameraPairing({ file, setAddress, lifetimeMs = CODE_LIFETIME_MS }) {
  let invitation;
  let saving = false;

  async function savePairedAddress(address, accepted = null) {
    if (saving) return 409;
    const temporaryFile = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    saving = true;
    try {
      await writeFile(temporaryFile, JSON.stringify({ address }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporaryFile, file);
      if (accepted === null || invitation === accepted) invitation = null;
      setAddress(address);
      return 204;
    } catch (error) {
      await unlink(temporaryFile).catch(() => {});
      console.warn("[camera-pairing] could not save camera address:", error.message);
      return 500;
    } finally {
      saving = false;
    }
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
      return savePairedAddress(address, invitation);
    },

    async pairLocal() {
      return savePairedAddress("127.0.0.1");
    },
  };
}
