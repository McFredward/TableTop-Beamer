import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyPendingRelease } from "../src/server/release-update.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
if (!existsSync(path.join(root, ".ttb-update", "pending.json"))) {
  console.log("[restart] Restarting TT-Beamer.");
} else {
  try {
    await applyPendingRelease(root);
    console.log("[update] Release installed.");
  } catch (error) {
    console.error(`[update] ${error.message}`);
    process.exitCode = 1;
  }
}
