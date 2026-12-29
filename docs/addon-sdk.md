# TableTop Beamer Add-on SDK & Development Principles

This document defines the architecture, UX rules, security boundaries, and SDK API for developing community add-ons for **TableTop Beamer**.

## 1. Core Principles (Mandatory)

1. **Board-First Integration — No Separate App Window**
   - Installing an add-on under **Settings -> Add-ons** adds **zero** launch buttons or banners to the Dashboard.
   - Instead, the add-on registers a **Board** that appears directly in the **Boards** dropdown (**Settings -> Board**), right alongside classic printed boards (e.g., Nemesis) and **Wargame / RPG**.
   - Selecting that board activates the add-on natively inside TableTop Beamer.

2. **Shared TableTop Beamer Shell & Header**
   - TableTop Beamer always owns:
     - The top bar (`TableTop Beamer`, version badge, active board label, Dark/Light theme switch)
     - The primary `Dashboard | Settings` view switcher
     - The shared `Camera / Projection / Audio` tools strip
     - The main layout split: left stage container (`.projection-area`) and right sidebar (`#control-panel`)
   - Add-ons mount their custom elements into dedicated host slots (`sdk.stageHost`, `sdk.dashboardHost`, `sdk.settingsHost`) — identical to how **Wargame / RPG** integrates its custom tools dock.

3. **Obsidian Design Language (Dark & Light Themes)**
   - Add-ons must follow the same visual hierarchy and design tokens as **Wargame / RPG** (`src/styles/design-system/foundations.css`):
     - Surfaces: `--c-bg`, `--c-bg-raised`, `--c-surface`, `--c-surface-2`, `--c-surface-3`
     - Borders: `--c-border`, `--c-border-str`
     - Typography: `--rd-font-body`, `--rd-font-display`, `--rd-font-mono`, `--c-text`, `--c-text-2`, `--c-text-3`
     - Accents & states: `--c-accent`, `--c-accent-fg`, `--c-accent-bg`, `--c-danger`, `--c-warn`
     - Radii: `--rd-r-sm`, `--rd-r-md`, `--rd-r-lg`, `--rd-r-pill`
   - Prefer the SDK UI builders (`sdk.ui.createCard`, `createDrawer`, `createButton`, `createRow`, `createField`, `createBadge`, `createStatus`) and `.rd-btn` / `.rd-btn-primary` / `.rd-btn-ghost` classes so primary play controls sit cleanly at the top and secondary tools fold into collapsible drawers.
   - Keep `sdk.stageHost` pure in normal Dashboard view (no bottom toolbar under the board/table); place quick action controls with icons in the right sidebar (`sdk.dashboardHost`, matching Wargame / RPG) and show a bottom bar inside `sdk.stageHost` only when `body.platform-mobile-fullscreen-stage` (Fullscreen) is active.
   - Disable browser video overlays on live camera `<video>` elements (`disablePictureInPicture`, `disableRemotePlayback`, and `pointer-events: none`) so browsers never show a Picture-in-Picture hover button over the stage.
   - Always test both **Obsidian Dark** and **Obsidian Light** themes (via the top-right theme toggle).

4. **Strict DOM & CSS Isolation**
   - Wrap all add-on DOM inside a root class `.ttb-addon-<id>` and scope **every** CSS rule to `.ttb-addon-<id>` (never style bare `body`, `*`, `button`, `input`, `select`, `h1`, `h2`, `.panel`, or `#stage`).
   - Prefix or container-scope DOM IDs so they never collide with TableTop Beamer's `#stage`, `#control-panel`, or other add-ons.
   - Load stylesheets via `sdk.loadStylesheet(...)` so TableTop Beamer automatically removes them when switching to another board.

5. **Single Output & Camera Pipeline (`Pi / Linux` or `This PC` via `/output/`)**
   - In TableTop Beamer, **Output & Camera** (`Projection -> Output & camera`) is the single source of truth for **both** the board camera and projector output across every board (Nemesis, Wargame / RPG, and all Add-ons):
     - **Pi / Linux (`outputMode: "ssh"` / `"manual"`):** `/output/` runs on the Pi / Linux device, captures the USB camera, streams frames to `/api/camera/latest.jpg`, and displays `/ssr`.
     - **This PC (`outputMode: "local"`):** `/output/` runs in a local browser window on this PC, captures the USB camera, streams frames to `/api/camera/latest.jpg`, and displays `/ssr`.
   - **Mandatory browser & camera rules:**
     - **Never call `navigator.mediaDevices.getUserMedia({ video })` in the Dashboard.** Always consume the board camera through `sdk.camera` (`/api/camera/status` + `/api/camera/latest.jpg`), and never render a duplicate local webcam selector or separate beamer popup window.
     - **Never duplicate TableTop Beamer's built-in settings.** Do not build redundant `Camera & table setup`, `Output & camera`, `Projector (/output/)` calibration, or `AI Settings` / `Test AI` drawers inside your add-on dashboard:
       - Use `board.camera: { mode: "live", highRes: false, fps: 10, liveFpsControl: true }` + `sdk.camera.createLiveFpsRow()` so live camera framerate (`2 / 5 / 10 / 15 / 20 fps`) is adjusted in the exact same places as **Wargame / RPG** (Dashboard sidebar and **Settings -> Board**).
       - Use `board.calibrationMode: "table"` + `sdk.camera.getCalibrationMap()` to consume TableTop Beamer's **Projection -> Auto calibrate** optical `surface` map automatically (instead of asking the user to run a second dot-pattern projector calibration).
       - Use `settings.ai` + `sdk.ai.mountProviderSetup(...)` so AI configuration and connection tests live solely in **Settings -> AI -> Add-ons**.
     - **`/output/` (board camera capture + projector) & `/ssr` require a Chromium-based browser** (Chrome, Edge, or Chromium — `ImageCapture`, `OffscreenCanvas`, WebRTC).
     - **The Dashboard works in any modern browser** (phone, tablet, desktop — Chrome, Edge, Firefox, Safari). Add-on dashboard modules must not crash on Chromium-only APIs such as `track.requestFrame()` without fallback (use `sdk.camera.openStream()`, which handles cross-browser canvas streaming automatically).

6. **Clean Mount / Unmount Lifecycle**
   - Switching from an add-on board to another board (e.g. Nemesis or Wargame) calls your `unmount()` / `sdk.onCleanup(...)` handlers and aborts `sdk.signal`.
   - On unmount you **must** release camera stream readers, microphones, `setInterval`/`requestAnimationFrame` loops, Web Workers, `EventSource` connections, and projector output streams.
   - Switching back to the add-on board calls `mount(sdk)` again and must restore cleanly without requiring a browser reload.

7. **Board-Scoped Projector Output (`/ssr`)**
   - `/ssr` renders the stream sent to `/output/` (Raspberry Pi, Linux, or Windows projector).
   - Provide an `outputModule` exporting `mount(sdk)` (returning a cleanup function or exporting `unmount()`).
   - TableTop Beamer mounts `outputModule` **only while your add-on's board is active** and unmounts it immediately when the user switches to another board.

8. **Security, Privacy & Data Separation**
   - Add-ons execute inside the local TableTop Beamer Node.js process; catalog entries always pin an exact reviewed 40-character Git commit SHA.
   - Serve **only** static client files inside a dedicated `page/` (or `client/`) directory via `createStaticAssetHandler(...)`. Never expose `index.mjs`, server source files, or `-data/` over HTTP.
   - Restrict hardware/local API routes to localhost using `isLocalRequest(req)`.
   - Store all persistent user/runtime data in `extensions/<id>-data/` (beside `extensions/<id>/`) so updates and uninstalls preserve user settings.
   - Avoid adding new npm dependencies to TableTop Beamer core. Keep large ML weights or differently licensed assets (e.g., AGPL models) outside the main repo with SHA-256 verification and a graceful offline fallback.

---

## 2. Directory Layout

Installed layout inside TableTop Beamer (your add-on's GitHub repository root contains the files inside `my-game/` directly — do **not** wrap them in an `extensions/` subfolder inside your repo):

```text
extensions/
  my-game/                     # Managed by installer (replaced on update)
    index.mjs                  # Server entrypoint exporting defineAddon(...)
    server/                    # Optional server routes/helpers (never HTTP-exposed)
    page/                      # Client assets served via createStaticAssetHandler
      addon-client.js          # Integrated dashboard + stage module (mount(sdk))
      addon-style.css          # Scoped styles under .ttb-addon-my-game
      output.js                # Optional /ssr projector output module (mount(sdk))
    test/                      # Node built-in tests (`node --test`)
  my-game-data/                # Persistent user data & downloaded models (preserved)
```

---

## 3. Server SDK (`src/server/addon-sdk.mjs`)

```js
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defineAddon,
  createStaticAssetHandler,
  isLocalRequest,
} from "../../src/server/addon-sdk.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = "/extensions/my-game/";
const servePage = createStaticAssetHandler({
  baseUrl: BASE,
  rootDir: path.join(__dirname, "page"),
});

export default defineAddon({
  id: "my-game",
  name: "My Game",
  version: "1.0.0",
  description: "Short summary shown in Settings -> Add-ons.",
  board: {
    id: "my-game",
    name: "My Game",
    subtitle: "Card / Board Companion",
    aspectRatio: [16, 9],
    disabledSettingsTabs: ["rooms", "areas", "objects", "animations"],
    hasCustomStage: true,
    projectionManagedByAddon: true,
  },
  dashboardModule: `${BASE}addon-client.js`,
  outputModule: `${BASE}output.js`,
  async handleAction(action, payload, ctx) {
    return { ok: true };
  },
  async handleRequest(req, res, hostApi) {
    const pathname = new URL(req.url, "http://localhost").pathname;
    if (pathname.startsWith(`${BASE}api/`)) {
      if (!isLocalRequest(req)) {
        req.resume();
        res.writeHead(403).end("local only");
        return;
      }
      // handle add-on API ...
      return;
    }
    return servePage(req, res);
  },
});
```

### `board` Descriptor Options

| Field | Default | Purpose |
| --- | --- | --- |
| `id` | addon `id` | Board ID in `/api/boards` and `#board-select` |
| `name` | `id` | Display name in **Boards** dropdown and topbar |
| `subtitle` | `""` | Optional short subtitle |
| `aspectRatio` | `[16, 9]` | Default stage aspect ratio |
| `camera` | `{ mode: "highres", highRes: true, fps: 2, liveFpsControl: false }` | Preferred `/output/` camera capture mode while this board is active. Set `{ mode: "live", highRes: false, fps: 10, liveFpsControl: true }` for smooth live video (matching Wargame / RPG; `2 fps` automatically switches to full 4K, and **Auto calibrate** always uses 4K) |
| `calibrationMode` | `"table"` | `"table"` makes **Calibrate** and **Auto calibrate** calibrate the full physical table surface (like Wargame / RPG); `"board"` uses printed-board calibration |
| `disabledSettingsTabs` | `["rooms", "areas", "objects", "animations"]` | Settings subtabs disabled while this board is active |
| `hasCustomStage` | `true` | Whether `mount(sdk)` renders into `sdk.stageHost` |
| `hideClassicBoardPanels` | `true` | Hides Nemesis/printed-board room/animation panels |
| `hideWargameDock` | `true` | Hides Wargame / RPG dock |
| `hideXenoAiPanel` | `true` | Hides Nemesis AI Intruder panel |
| `hideCameraEffectsSwitch` | `true` | Hides Nemesis piece-recognition switch |
| `showPlatformFeatures` | `false` | Keeps `#platform-settings-panel` hidden under Settings -> Board |
| `projectionManagedByAddon` | `false` | Signals that `/ssr` output is driven by `outputModule` |

---

## 4. Client SDK (`src/app/lib/addon-sdk.js`)

Your `dashboardModule` exports `async function mount(sdk)` and returns a cleanup function (or uses `sdk.onCleanup(...)`).

```js
export async function mount(sdk) {
  await sdk.loadStylesheet("addon-style.css");
  sdk.setCustomStageActive(true);

  const stageRoot = document.createElement("div");
  stageRoot.className = "ttb-addon-my-game ttb-addon-my-game-stage";
  stageRoot.textContent = "Interactive table view";
  sdk.stageHost.append(stageRoot);

  const panelRoot = document.createElement("div");
  panelRoot.className = "ttb-addon-my-game ttb-addon-my-game-dashboard";

  const { card, body } = sdk.ui.createCard({ title: "My Game", badge: "Ready" });
  const status = sdk.ui.createStatus("Connected");
  body.append(
    sdk.ui.createRow(
      sdk.ui.createButton("Start turn", {
        variant: "primary",
        onClick: () => { status.textContent = "Turn started"; },
      }),
    ),
    status,
  );

  const { drawer, body: drawerBody } = sdk.ui.createDrawer({ title: "Advanced", open: false });
  drawerBody.append(sdk.ui.createStatus("Optional tools live in collapsible drawers."));

  panelRoot.append(card, drawer);
  sdk.dashboardHost.append(panelRoot);

  sdk.onThemeChange((theme) => {
    // React if canvas/WebGL colors depend on dark vs light theme
  });

  // Subscribe to TableTop Beamer's central Output & Camera (/output/ on Pi or This PC)
  sdk.camera.onStatusChange((rawStatus, summary) => {
    status.textContent = summary.text;
  });
  // Optional: attach the cross-browser /output/ camera stream to a <video>
  // const { stream } = sdk.camera.openStream();
  // videoEl.srcObject = stream;

  return () => {
    // Stop timers, mics, workers, EventSources here
  };
}
```

### `sdk.camera` Reference

| Method | Description |
| --- | --- |
| `sdk.camera.getStatus()` | Fetches `GET /api/camera/status` (`outputMode`: `"local"` \| `"ssh"` \| `"manual"`, `status`, `address`, `frame`) |
| `sdk.camera.formatStatus(raw)` | Formats a consistent summary `{ state, mode, modeLabel, streaming, text, hint }` |
| `sdk.camera.onStatusChange(cb)` | Subscribes to live status changes (and `Output & camera` tab switches); auto-cleaned on unmount |
| `sdk.camera.openStream(opts)` | Returns `{ stream, stop, setTargetFps, getTargetFps, hasFrame, waitForFirstFrame }` backed purely by `/api/camera/latest.jpg` (cross-browser, zero `getUserMedia` prompt, dynamically follows the active live FPS) |
| `sdk.camera.getLiveFps()` | Reads the active live camera target FPS from `GET /api/platform/camera/stream-settings` |
| `sdk.camera.setLiveFps(fps)` | Updates the server stream FPS (`PUT /api/platform/camera/stream-settings`), persists `surface.liveCameraFps` per board, and syncs Dashboard + **Settings -> Board** |
| `sdk.camera.onLiveFpsChange(cb)` | Subscribes to live FPS changes (`ttb:live-camera-fps-changed`); auto-cleaned on unmount |
| `sdk.camera.createLiveFpsRow(opts)` | Builds the exact same **Live camera FPS** (`2 / 5 / 10 / 15 / 20 fps`) row used by Wargame / RPG, bidirectionally synced with **Settings -> Board** |
| `sdk.camera.getCalibrationMap()` | Fetches `GET /api/platform/camera/calibration-map?boardId=...` (`{ available, grid, surface, profileId }`) from TableTop Beamer's **Projection -> Auto calibrate** |
| `sdk.camera.openSettings()` | Opens TableTop Beamer's central **Projection -> Output & camera** dialog |
| `sdk.setTopSwitch(opts)` | Mounts a top-bar toggle slider beside `Camera` (matching Nemesis's `Camera effects` and Wargames' `Live camera`, e.g., quick **Cloud AI** on/off switch); auto-cleaned on unmount |

### Shared Multi-Provider AI & Settings Contributions (`settings.ai`, `hostApi.ai`, `sdk.ai`)

Add-ons that use an LLM (vision, rules Q&A, voice parsing, etc.) MUST NOT hardcode a single vendor CLI or force manual terminal installs. Instead, declare a `settings.ai` tab in `index.mjs` and call TableTop Beamer's shared multi-provider AI service:

- **Subscriptions (automatic CLI install + browser sign-in):** Google Antigravity, Claude Code, OpenAI Codex
- **API Keys (automatic verification):** Anthropic API, OpenAI API, Google Gemini API

1. Declare `settings.ai` in `index.mjs`:
   ```js
   settings: {
     ai: {
       id: "my-game-ai",
       title: "My Game AI",
       subtitle: "Vision lookup & rules assistant",
       scopeLabel: "Cloud",
       scopeKind: "cloud", // "cloud" | "local" | "gpu"
       module: "/extensions/my-game/addon-ai-settings.js",
     },
   },
   ```
   When installed, TableTop Beamer automatically adds a **My Game AI** tab under **Settings -> AI -> Add-ons** (and auto-selects it when opening Settings -> AI while your board is active). Uninstalling the add-on removes the tab automatically.

2. Mount the shared **AI Model Access** setup widget inside `addon-ai-settings.js`:
   ```js
   export function mount(sdk) {
     const grid = document.createElement("div");
     grid.className = "addon-ai-grid";
     const providerSlot = document.createElement("div");
     grid.append(providerSlot);
     sdk.aiPanelHost.append(grid);
     // Embeds TableTop Beamer's full 6-provider auto-install / sign-in / API-key wizard:
     sdk.ai.mountProviderSetup(providerSlot);
   }
   ```

3. Call `hostApi.ai.prompt(...)` from your server route `handleRequest(req, res, hostApi)`:
   ```js
   const out = await hostApi.ai.prompt({
     systemPrompt: "Return JSON only.",
     userPrompt: "Parse this command.",
     images: [{ base64: jpegBase64, mimeType: "image/jpeg" }], // optional
     schema: myJsonSchema,       // omit + set responseFormat: "text" for plain text
     responseFormat: "json",     // "json" | "text"
     modelTier: "fast",          // "fast" (Haiku/Flash/mini) | "default"
     effort: "low",              // "low" | "medium" | "high"
   });
   // out: { ok, text, json, providerId, providerLabel, providerKind, model, usage: { tokensIn, tokensOut, costUsd }, ms }
   ```

| `sdk.ai` Method | Description |
| --- | --- |
| `sdk.ai.getStatus()` | Fetches `GET /api/platform/ai/provider-status` (masked active provider, model, ready/verified flags) |
| `sdk.ai.onStatusChange(cb)` | Subscribes to live AI provider changes (`ttb:ai-provider-changed`); auto-cleaned on unmount |
| `sdk.ai.openSettings(moduleId?)` | Opens **Settings -> AI** directly onto this add-on's AI tab |
| `sdk.ai.mountProviderSetup(el)` | Mounts TableTop Beamer's shared 6-provider **AI Model Access** setup panel into `el` |
| `sdk.ai.testConnection()` | Runs a quick verification ping via `POST /api/platform/ai/test` |

### `/ssr` Output Module (`outputModule`)

TableTop Beamer automatically suppresses `#addon-ssr-output-host` while **Projection -> Auto calibrate** preview, **Global scale** calibration, or manual **Calibrate** align-mode is active, so add-on overlays never cover calibration targets on `/output/`.

```js
export function mount(sdk) {
  const frame = document.createElement("iframe");
  frame.src = `${sdk.baseUrl}pi-screen.html`;
  frame.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;border:0;z-index:2147483647;background:#000;visibility:hidden";
  const onMsg = ({ source, data }) => {
    if (source === frame.contentWindow && typeof data?.visible === "boolean") {
      frame.style.visibility = data.visible ? "visible" : "hidden";
    }
  };
  window.addEventListener("message", onMsg, { signal: sdk.signal });
  sdk.outputHost.append(frame);
  return () => frame.remove();
}
```

---

## 5. Model Weights, GitHub Releases & Catalog Registration

### Hosting Trained Model Weights via GitHub Releases (Mandatory for ML Add-ons)

Just like TableTop Beamer hosts its Nemesis vision weights via GitHub Releases, add-ons that use local ML models (ONNX, PyTorch, Whisper, etc.) or large binary assets **must**:

1. **Publish weights as GitHub Release assets** on the add-on's own GitHub repository (e.g., `https://github.com/<owner>/<repo>/releases/download/<tag>/<model>.onnx`). Do **not** commit large binary weights directly to Git history.
2. **Download on demand into `extensions/<id>-data/`** (never into `extensions/<id>/`, which is atomically replaced during add-on updates).
3. **Verify SHA-256 checksums** before moving downloaded files into place (atomic `.part` -> final rename) and remove corrupted files immediately.
4. **Provide a graceful fallback** (or clear status message) if the user is offline or the release is temporarily unreachable.
5. **Keep the release public** before requesting official catalog registration so every TableTop Beamer user can download both the add-on code and its model weights automatically without authentication.

### Official Catalog Registration vs. Local Custom GitHub Testing

- **Official Catalog (`EXTENSION_CATALOG` in `src/server/extension-catalog.mjs`):**
  - An add-on must be registered in `EXTENSION_CATALOG` (pointing to its public GitHub repository and a reviewed 40-character commit SHA) before it appears in **Settings -> Add-ons** for all TableTop Beamer users.
  - Once registered, TableTop Beamer downloads the add-on directly from the add-on's GitHub repository (`codeload.github.com/<owner>/<repo>/tar.gz/<commit>`) and the add-on downloads its own weights from its own GitHub Releases.
- **Local Custom GitHub Add-ons (for development & private testing):**
  - Under **Settings -> Add-ons -> Add custom add-on (GitHub URL)** on localhost, developers can paste any GitHub URL (`https://github.com/owner/repo`, optional branch/tag/commit) to add, install, check for updates, and remove an add-on **locally only**.
  - Custom entries are stored exclusively in gitignored `config/extensions.local.json` (blocked from static HTTP access) and never committed to TableTop Beamer. For private repositories, TableTop Beamer falls back to local `git` / SSH credentials configured on the host PC.

---

## 6. Validation & Testing Checklist

Before opening a PR to register an add-on in `EXTENSION_CATALOG`:

1. Run the SDK validator:
   ```bash
   node scripts/validate-addon.mjs extensions/<id>
   ```
2. Verify all model weights/large assets are published on a public **GitHub Release** of your add-on repository with SHA-256 verification and stored under `extensions/<id>-data/`.
3. Verify local testing via **Settings -> Add-ons -> Add custom add-on (GitHub URL)** (`config/extensions.local.json`):
   - Add & install via your GitHub repository URL (no restart).
   - Select your board in **Settings -> Board -> Board** dropdown.
   - Verify header, Dark/Light theme toggle, `Dashboard | Settings` navigation, and `Camera / Projection / Audio` tools stay intact.
   - Switch to **Wargame / RPG** or **Nemesis** and back to your add-on board — verify camera streams, mics, workers, and timers stop cleanly and remount cleanly.
   - Verify `/extensions/<id>/index.mjs` and `/extensions/<id>-data/...` return `404`.
   - Remove / delete under **Settings -> Add-ons** — verify the board disappears from the Boards dropdown and `extensions/<id>-data/` is preserved.
