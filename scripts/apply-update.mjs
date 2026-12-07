import { fileURLToPath } from "node:url";
import { applyPendingRelease } from "../src/server/release-update.mjs";

try {
  await applyPendingRelease(fileURLToPath(new URL("../", import.meta.url)));
  console.log("[update] Release installed.");
} catch (error) {
  console.error(`[update] ${error.message}`);
  process.exitCode = 1;
}
