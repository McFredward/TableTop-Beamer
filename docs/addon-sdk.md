# TableTop Beamer Add-on SDK & Development Principles

This document defines the architecture, UX rules, security boundaries, and packaging formats for community add-ons in **TableTop Beamer**.

## 0. Board Package vs. Add-on SDK — Choose the Right Format (Mandatory)

> **Core rule:** The **Add-on SDK** (`index.mjs`) is **ONLY** for special boards or games that bring genuinely custom features that TableTop Beamer does not have built in — such as custom Dashboard controls, custom recognition / ML models, custom game engines, or custom `/ssr` rendering.
>
> If your game is a **normal board game** with board artwork, rooms, play areas, objects, animations, and audio, **do NOT build an SDK add-on**. Export it as a **Board Package** instead — you can host the exact exported package contents directly in a GitHub repository and distribute/install it through **Settings -> Add-ons** with **zero code**.

| Criterion | Board Package Add-on (`kind: "board-package"`) | SDK Add-on (`kind: "sdk"`) |
| --- | --- | --- |
| **When to use** | Standard board games: board artwork, rooms, clusters, play areas, objects, animations (GIF/MP4/WebM), audio, projection profiles | Special games needing custom Dashboard controls, custom ML/CV models, custom rules/engines, custom `/ssr` overlays, or custom AI workflows |
| **Executable code** | **None** (pure data + media, zero JS executed) | Node.js server entrypoint (`index.mjs`) + browser ES modules |
| **GitHub repo contents** | Exact unzipped contents of **Settings -> Board -> Export Board (`.zip`)**: `package.json` (`schema: "tt-beamer.board-package.v4"`), `config/boards/assets/...`, `resources/...` | `index.mjs`, optional `server/`, `page/`, plus model weights via **GitHub Releases** |
| **Install & updates** | Instant hot-install and hot-update (**no server restart**) | Hot-install; updates require server restart to reload ESM |
| **Distribution** | Official `EXTENSION_CATALOG` or local custom GitHub URL (`Settings -> Add-ons`) | Official `EXTENSION_CATALOG` or local custom GitHub URL (`Settings -> Add-ons`) |

### Hosting a Board Package Add-on on GitHub (Zero SDK)

1. Build your board in TableTop Beamer as usual (board image, rooms, play areas, objects, animations, sounds, projection profiles).
2. Export it via **Settings -> Board -> Export Board (`.zip`)**.
3. Extract the `.zip` directly into the root of your GitHub repository (do **not** add an `index.mjs`) and set your own `"version"` string in `package.json` (mandatory — TableTop Beamer exports `"version": "1.0.0"` by default; bump it whenever you publish an update, using any numbering scheme you prefer such as `"1.1.0"`, `"2.0"`, or `"2026.12"`):
   ```text
   my-board-game-repo/
     package.json                      # schema: "tt-beamer.board-package.v4", version: "1.0.0"
     config/boards/assets/my-board.png # board artwork (and optional calibration image)
     resources/animations/...          # referenced animations (GIF / MP4 / WebM)
     resources/sounds/...              # referenced sound effects / speech
     README.md                         # optional documentation (ignored by installer)
   ```
4. Validate locally before publishing:
   ```bash
   node scripts/validate-addon.mjs /path/to/my-board-game-repo
   ```
5. Test locally via **Settings -> Add-ons -> + Add from GitHub**, or submit a PR adding your repository, `version`, and pinned commit SHA to `EXTENSION_CATALOG` (`kind: "board-package"`).
   - TableTop Beamer imports the board, assets, and referenced resources automatically (never overwriting built-in boards or shared resources used by other boards).
   - Updates apply live without restarting TableTop Beamer, while keeping any local projector calibration profiles you saved on your PC.
   - Removing the add-on under **Settings -> Add-ons** removes the board and cleans up add-on-owned assets while preserving any resources still referenced by other boards.

---

## 1. Core Principles for SDK Add-ons (Mandatory)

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

8. **Mandatory Author-Chosen Version Number**
   - **Every add-on (both Board Package Add-ons and SDK Add-ons) MUST declare a non-empty `version` string** (`"version"` in `package.json` for Board Packages, `version` in `defineAddon({ ... })` for SDK Add-ons).
   - The add-on author decides the versioning scheme freely (e.g. `"1.0.0"`, `"2.1"`, `"2026.12"`, `"1.4.0-beta.1"` — 1–32 chars matching `[A-Za-z0-9._+-]`).
   - Bump `version` on each release so TableTop Beamer can clearly show users what version is currently installed and which version an update upgrades to (e.g. `v1.0.0 -> v1.2.0`).

9. **Security, Privacy & Data Separation**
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

## 3. Server SDK (`src/server/addon-sdk.mjs` — v1.3.0)

```js
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defineAddon,
  createStaticAssetHandler,
  createSseHub,
  readJsonBody,
  readRawBody,
  sendJson,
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
    subtitle: "Printed Board or Table Companion",
    aspectRatio: [16, 9],
    calibrationMode: "table", // "table" (full table) or "board" (printed board)
    hasCustomStage: true,     // false to draw onto TableTop Beamer's calibrated board canvas!
    disabledSettingsTabs: ["rooms", "areas", "objects", "animations"],
    projectionManagedByAddon: true,
  },
  dashboardModule: `${BASE}addon-client.js`,
  outputModule: `${BASE}output.js`,
  async init(hostApi) {
    // Persistent sandboxed storage in extensions/my-game-data/
    const saved = await hostApi.storage.readJson("state.json", { round: 1 });
    // Read/mutate board state from init() or handleRequest() too:
    // const boardCtx = hostApi.board("my-game");
  },
  async onUninstall(hostApi) {
    // Optional: invoked ONLY when the user explicitly removes/uninstalls the add-on
    // (NEVER on updates or server restarts). Clean up custom model-weight directories here;
    // keep user settings, alignment profiles, and saved media intact.
  },
  async handleAction(action, payload, ctx) {
    if (action === "nextRound") {
      const round = (Number(ctx.getBoardState().round) || 1) + 1;
      ctx.patchBoardState({ round });
      return { round };
    }
    return { ok: true };
  },
  async handleRequest(req, res, hostApi) {
    const pathname = new URL(req.url, "http://localhost").pathname;
    if (pathname === `${BASE}api/upload-board` && req.method === "POST") {
      if (!isLocalRequest(req)) return sendJson(res, 403, { error: "local only" });
      const buf = await readRawBody(req, { maxBytes: 15 * 1024 * 1024 });
      await hostApi.storage.writeFile("board.png", buf);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === `${BASE}api/board.png` && req.method === "GET") {
      const buf = await hostApi.storage.readFile("board.png");
      if (!buf) { res.writeHead(404).end(); return; }
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      res.end(buf);
      return;
    }
    return servePage(req, res);
  },
});
```

### Server SDK Utilities & `hostApi` (v1.1.0)

| Export / `hostApi` Member | Purpose |
| --- | --- |
| `hostApi.storage` (`createAddonStorage`) | Atomic, traversal-safe persistence inside `extensions/<id>-data/` (preserved across updates & uninstalls): `readJson(name, fallback)`, `writeJson(name, data)`, `readFile(name)`, `writeFile(name, buf)`, `deleteFile(name)`, `exists(name)`, `listFiles(subDir)`, `resolvePath(name)` |
| `hostApi.board(boardId)` | Full board state/overlay context (`getBoard`, `getSnapshot`, `getBoardState`, `patchBoardState`, `setHighlights`, `spawnStamp`, `clearStamps`, `setLayerPreset`, `setObjectState`, `getOcclusionMasks`, `getTrackedMarkers`, `checkLineOfSight`) usable from `init()` and `handleRequest()` (not only `handleAction()`) |
| `hostApi.vision.getObjects(modelId)` | Reads latest detected objects from TableTop Beamer's local camera vision daemon for a registered `cameraModels` entry |
| `hostApi.registerApiRoute(prefix, handler)` / `hostApi.registerLifecycleHooks(hooks)` / `hostApi.registerAssetMap(entries)` | Advanced hooks used by built-in and full-engine add-ons to expose custom `/api/...` routes, board/track/overlay lifecycle hooks, and fallback board/resource asset files |
| `hostApi.ai.prompt(opts)` | Shared 6-provider LLM / Vision call (Google Antigravity, Claude Code, Codex, Anthropic, OpenAI, Gemini) |
| `hostApi.speak(opts)` | Synthesize narration via TableTop Beamer's TTS engine |
| `hostApi.getModelPath(modelId)` | Absolute path to a GitHub-Release-downloaded model file in `extensions/<id>-data/` |
| `createStaticAssetHandler(opts)` | Safe static asset server with path-traversal protection and MIME types for HTML/JS/CSS/JSON/SVG/PNG/JPG/WEBP/GIF/MP3/WAV/OGG/M4A/MP4/WEBM/WASM/WOFF2/ONNX |
| `createSseHub({ heartbeatMs, maxClients })` | Reusable Server-Sent Events hub (`subscribe(req, res, opts)`, `broadcast(event, data)`, `clientCount()`, `closeAll()`) |
| `readRawBody(req, { maxBytes })` / `readJsonBody(req, { maxBytes })` / `sendJson(res, status, data)` | Safe size-bounded HTTP request/response helpers (throws `statusCode: 413` on overflow, `400` on invalid JSON) |

### `board` & Multi-Board (`boards`) Descriptor Options

Declare a single `board: { ... }` or multiple boards via `boards: [ { id: "my-game-a", ... }, { id: "my-game-b", ... } ]` when one add-on ships several map sides or expansions sharing the same UI, AI tab, and models.

| Field | Default | Purpose |
| --- | --- | --- |
| `id` | addon `id` | Board ID in `/api/boards` and `#board-select` |
| `name` | `id` | Display name in **Boards** dropdown and topbar |
| `subtitle` | `""` | Optional short subtitle |
| `aspectRatio` | `[16, 9]` | Default stage aspect ratio |
| `imageSrc` | built-in SVG placeholder | Custom board artwork URL under `/extensions/<id>/...` (including dynamic routes serving user-uploaded board scans from `hostApi.storage`) or `data:image/svg+xml;...` |
| `imageWidth` / `imageHeight` | derived from `aspectRatio` | Reference canvas dimensions for the board |
| `rooms` | `[]` | Optional array of named polygon/hex zones (`{ id, name, polygon: [[x, y], ...], x, y, radius, meta }`, normalized `[0..1]`). Enables printed-board tap hit-testing (`sdk.surface.onTap`), room animations, and default full-board `playAreas` |
| `clusters` | `[]` | Optional array of room groups (`{ clusterId, name, roomIds }`) |
| `playAreas` | auto (when `rooms` present) | Optional custom play-area polygons (`{ id, name, kind, polygon, holes }`) for inside/outside effects |
| `roomFx` / `insideFx` / `outsideFx` | `{ animations: [] }` | Optional native TableTop Beamer animation profiles (`coded`, `gif`, `mp4`) with `assetRef` and audio paths under `/extensions/<id>/...` or `/resources/...` (served via `createStaticAssetHandler`) |
| `defaultAnimations` | `[]` | Optional native animations (`{ scope: "room" \| "cluster" \| "global", type, roomId, clusterId, ... }`) started automatically when the board loads |
| `hideRoomLabels` | `false` | Set `true` for dense hex/grid printed boards (e.g. Mr. Jack, Catan) to hide SVG room text labels while keeping room polygons & hit-testing active |
| `disableBuiltinRoomClick` | same as `hideClassicBoardPanels` | Disables built-in Dashboard room-click animations & selection highlights on `[data-room-id]` polygons so `sdk.surface.onTap(...)` has exclusive control without firing classic room FX |
| `camera` | `{ mode: "highres", highRes: true, fps: 2, liveFpsControl: false }` | Preferred `/output/` camera capture mode while this board is active. Set `{ mode: "live", highRes: false, fps: 10, liveFpsControl: true }` for smooth live video (matching Wargame / RPG; `2 fps` automatically switches to full 4K, and **Auto calibrate** always uses 4K) |
| `calibrationMode` | `"table"` | `"table"` makes **Calibrate** and **Auto calibrate** calibrate the full physical table surface (like Wargame / RPG); `"board"` uses printed-board calibration |
| `disabledSettingsTabs` | `["rooms", "areas", "objects", "animations"]` | Settings subtabs disabled while this board is active (pass `[]` for hybrid games that also use TableTop Beamer's built-in room/animation editors) |
| `hasCustomStage` | `true` | `true`: add-on mounts its own stage view into `sdk.stageHost`. `false`: keeps TableTop Beamer's native calibrated board stage (`#stage` + `#board-image` + `#fx-canvas`) so add-ons draw procedural overlays via `sdk.canvas.registerOverlay(...)` and handle board clicks via `sdk.surface.onTap(...)` |
| `hideClassicBoardPanels` | `true` | Hides Nemesis/printed-board room & animation panels; set `false` for hybrid add-ons that combine custom controls with built-in TT-Beamer room/global animations |
| `hideWargameDock` | `true` | Hides Wargame / RPG tools dock; set `false` for wargame companions that extend the dock |
| `hideXenoAiPanel` | `true` | Hides Nemesis AI Intruder panel |
| `cameraEffects` | `!hideClassicBoardPanels && camera.mode !== "live"` | Set `true` to display TableTop Beamer's native **Camera effects** switch and vision model progress indicator beside the Camera button (ideal for printed-board piece-recognition add-ons); set `false` for manual/live-camera boards or add-ons that mount a custom `sdk.setTopSwitch(...)` instead |
| `hideCameraEffectsSwitch` | `!cameraEffects` | Legacy inverse alias of `cameraEffects` (prefer `cameraEffects: true \| false`) |
| `outputBootModules` | `[]` | Optional list of `/extensions/<id>/...` render/HUD modules to pre-load inside `/ssr` without pulling dashboard-only UI scripts into the 60fps SSR renderer |
| `showPlatformFeatures` | `false` | Set `true` to enable TableTop Beamer's modular tabletop tools (`physicalScale`, `measuringTools`, `layers`, `tableHud`) on this add-on board |
| `editable` | `false` | Set `true` (with optional `rawBoard`) so users can edit rooms, animations, and settings in-place; user edits persist as a local override in `config/boards/<id>.json` without modifying the add-on |
| `projectionManagedByAddon` | `false` | Signals that `/ssr` output is driven by `outputModule` |

All official boards (**Nemesis & Nemesis Lockdown**, **Frostpunk**, and **Wargame / RPG**) live in their own repositories using these exact Board Package and SDK contracts and pass `node scripts/validate-addon.mjs`.

---

## 4. Client SDK (`src/app/lib/addon-sdk.js` — v1.3.0)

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

### Printed-Board Companions (`hasCustomStage: false`, Canvas Overlays, Tap & Synced State)

For printed tabletop board games with custom rules, turn trackers, tap-on-hex interactions, and procedural 2D effects projected onto the physical board (such as *Mr. Jack*, *Pandemic*, *Gloomhaven*, or *Catan*):

1. Set `board: { hasCustomStage: false, calibrationMode: "board", hideRoomLabels: true, imageSrc: "/extensions/my-game/api/board.png", rooms: [...] }`.
2. In `dashboardModule`, subscribe to synchronized state (`sdk.state.onChange`), render controls in `sdk.dashboardHost`, handle clicks on the board via `sdk.surface.onTap(...)`, and draw onto the calibrated board canvas via `sdk.canvas.registerOverlay(drawFn)`.
3. In `outputModule`, subscribe to `sdk.state.onChange` and call `sdk.canvas.registerOverlay(drawFn)` (sharing the exact same renderer ES module!) — TableTop Beamer automatically warps your 2D canvas output through the saved projector calibration mesh on `/ssr`!

```js
// Shared procedural canvas overlay (works identically in dashboardModule AND outputModule!)
sdk.canvas.registerOverlay((ctx, { width, height, now, output, alignMode, board }) => {
  if (alignMode) return;
  const st = sdk.state.getBoardState();
  // Draw hex glows, gaslight flames, paths, or markers in [0..width] x [0..height]
});

// Tap-on-board / tap-on-hex interaction on the Dashboard (ignores drags & align mode)
sdk.surface.onTap(async ({ x, y, room, roomId }) => {
  if (!roomId) return;
  await sdk.invokeAction("selectHex", { hexId: roomId, x, y });
});

// Optional: let players upload their own copyrighted board photo (saved via hostApi.storage)
const upload = sdk.ui.createFileUploadButton("Upload board photo", {
  accept: "image/*",
  onFile: async (file) => {
    await sdk.apiFetch("api/upload-board", { method: "POST", body: await file.arrayBuffer() });
    await sdk.surface.refresh({ reloadImage: true });
  },
});
```

### Complete Client SDK Namespace Reference (v1.1.0)

| Namespace / Method | Description |
| --- | --- |
| `sdk.invokeAction(action, payload)` | Calls `POST /api/platform/extensions/<id>/action`, automatically feeds returned `snapshot` into TableTop Beamer's live state, and returns `{ ok, result, snapshot }` |
| `sdk.state` | Synchronized board state across Dashboard, LAN phones/tablets, and `/ssr`: `get()`, `getBoardState()`, `refresh()`, `patch(patch, { reset })`, `onChange((snapshot, boardState) => ...)` (auto-cleaned on unmount) |
| `sdk.canvas` | `registerOverlay(drawFn, { zIndex })` draws onto TableTop Beamer's calibrated, mesh-warped board canvas (`#fx-canvas`) on both Dashboard and `/ssr`; `registerHud(drawHudFn, { zIndex })` composites an unwarped `/ssr` projector HUD (e.g. turn banner / edge markers) into the single output canvas |
| `sdk.surface` | `getDefinition()` (live board definition with `rooms` & `clusters`), `hitTestRoom(x, y)` (normalized `[0..1]` polygon hit-test), `onTap(handler, { slopPx, suppressRoomClick })` (ignores pan/drag & align mode; optional `suppressRoomClick: true` suppresses built-in room clicks), `refresh({ reloadImage })` (reloads board catalog first, then cache-busts `#board-image` safely across Chromium & Firefox without losing the updated image on snapshot reapplies) |
| `sdk.audio` | `play(relOrUrl, { volume, loop })` (auto-stopped on unmount), `stopAll()`, `speak(text, { language, voiceModel, fallbackBrowser })` (uses `POST /api/platform/tts/speak` with browser `speechSynthesis` fallback) |
| `sdk.animations` | `ping({ x, y, color, label })` (3s pulsing spotlight on Dashboard + Projector), `setHighlights(list, { append })`, `clearHighlights()`, `clearAll()` |
| `sdk.events` | `subscribe(relPath, handlers)` opens a scoped `EventSource` under `/extensions/<id>/`, auto-parses JSON payloads, and closes cleanly on unmount |
| `sdk.ui` | Native Obsidian primitives: `createCard`, `createDrawer`, `createButton`, `createToggleButton` (`aria-pressed` + color accent), `createFileUploadButton`, `createBadge`, `createRow`, `createField`, `createStatus` |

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
   When installed, TableTop Beamer automatically shows your AI module tabs inside **Settings -> AI** whenever your board is selected (and selectable via the top-right Board dropdown, mirroring the Animation Editor). Uninstalling the add-on removes the tabs automatically.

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

### Hosting & Declaring Model Weights via GitHub Releases (Mandatory for ML Add-ons)

Just like TableTop Beamer hosts its Nemesis vision weights via GitHub Releases, SDK add-ons that use local ML models (ONNX, PyTorch, Whisper, etc.) or large binary assets **must** host those weights as **GitHub Release assets** on the add-on's own GitHub repository (never committed to Git history) and **declare them in `defineAddon({ models: [...] })`** so TableTop Beamer downloads, SHA-256-verifies, caches, and shows live download progress in the **Settings -> Add-ons** UI automatically:

```js
export default defineAddon({
  id: "my-game",
  name: "My Game",
  version: "1.2.0",
  models: [
    {
      id: "detector",
      name: "Piece Detector (ONNX)",
      releaseTag: "v1.2.0",            // GitHub Release tag on the add-on's repository
      asset: "piece-detector.onnx",    // Exact asset filename in that release
      // Alternative: explicit url: "https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>"
      fileName: "models/piece-detector.onnx", // Relative path inside extensions/<id>-data/ (defaults to asset)
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", // 64-char hex SHA-256
      sizeBytes: 44_200_000,           // Optional approximate size shown before Content-Length arrives
      required: true,                  // Default true: auto-downloaded during install & update
    },
  ],
  init(hostApi) {
    // Resolves directly to <root>/extensions/my-game-data/models/piece-detector.onnx
    const detectorPath = hostApi.getModelPath("detector");
  },
  // ...
});
```

How TableTop Beamer handles declared `models`:
1. **Live installation progress in UI:** During add-on install, update, and `+ Add from GitHub`, TableTop Beamer streams each required model from GitHub Releases and shows live step/percentage/MB progress bars right in **Settings -> Add-ons** and the add-on dialogs.
2. **Atomic SHA-256 verification:** Downloads write to a `.part` temp file, verify the 64-character `sha256` checksum on the fly, and atomically rename into `extensions/<id>-data/` only on match (corrupted `.part` files are deleted immediately).
3. **Smart cache across updates:** If the model file in `extensions/<id>-data/` already matches the declared `sha256`, add-on code updates skip re-downloading weights. Bumping `releaseTag` + `sha256` automatically downloads the new weights before swapping the update.
4. **On-demand & optional models:** Optional models (`required: false`) or missing models can be downloaded anytime via the **Download models** button on the add-on card (`POST /api/platform/extensions/:id/models/download`).
5. **Camera vision models (`cameraModels` / `camera-models.json`):** Add-ons that use TableTop Beamer's managed board vision daemon (such as Nemesis) declare `repository: "<owner>/<repo>"` on their add-on manifest and/or on each `cameraModels` entry / checkpoint. TableTop Beamer downloads `.onnx` / `.pth` camera weights directly from `https://github.com/<owner>/<repo>/releases/download/<releaseTag>/<fileName>` with SHA-256 verification and resolves optional adapter files (`pieceReview`, `detailAdapter`, `markerAppearance`) directly from the add-on folder first.
6. **Public releases required for catalog registration:** Keep the add-on's GitHub Releases public before submitting a PR to `EXTENSION_CATALOG` so every TableTop Beamer user can download both the add-on and its weights without authentication. (For local custom testing of private repos, TableTop Beamer falls back to local `gh release download` when available.)

### Uninstall Cleanup vs. Preserved Settings & Alignment Profiles

When a user removes an installed add-on in **Settings -> Add-ons**:

- **Deleted automatically:**
  - Add-on code (`extensions/<id>/`, or imported board/assets for Board Package add-ons)
  - Declarative SDK model weights in `extensions/<id>-data/models/`, tracked files listed in `extensions/<id>-data/.ttb-models-state.json`, and `.ttb-models-state.json` itself
  - Downloaded `.vision/<fileName>` camera model checkpoints owned exclusively by that add-on (after stopping the managed vision daemon first so file handles are released cleanly)
  - Any custom local model-weight stores cleaned up by the add-on's optional `onUninstall(hostApi)` hook (e.g. Wargame / RPG's `config/ai-models/weights/`)
- **Always preserved:**
  - All projector alignment & calibration profiles (`config/projection-profiles.json`, `config/runtime-active-grid.json`)
  - All settings and local user overrides (`config/global-defaults.json`, `config/boards/<id>.json`, `config/runtime-xeno-ai.json`, `.vision/settings.json`, `.vision/venv/`, `config/ai-credentials.local.json`)
  - Non-model user data inside `extensions/<id>-data/` (and user media such as `config/battlemaps/`)
  - External local Git repository folders added via **+ Local folder**
- **Updates never delete weights:** Updating an add-on replaces only its code, reuses matching cached weights, and **never** calls `onUninstall(hostApi)`.

### Official Catalog Registration, `main`-Branch Updates & Local Testing

- **Official Catalog (`EXTENSION_CATALOG` in `src/server/extension-catalog.mjs`):**
  - An add-on must be registered once in `EXTENSION_CATALOG` (pointing to its public GitHub repository) before it appears in **Settings -> Add-ons** for all TableTop Beamer users.
  - TableTop Beamer downloads the add-on directly from its GitHub repository (`main` branch) and downloads any declared `models` from its **GitHub Releases**.
- **How Add-on Developers Release Updates (Automatic via `main` Branch):**
  1. Develop and test changes on feature/dev branches — **TableTop Beamer strictly checks the `main` branch and ignores all other branches**.
  2. When ready to release, bump the add-on's `version` string (`version` in `index.mjs` for SDK Add-ons, or `"version"` in `package.json` for Board Package Add-ons).
  3. If ML weights changed, publish the new model file as a public **GitHub Release** asset and update `releaseTag`, `asset`, and `sha256` in `models: [...]`.
  4. Merge/push to **`main`**.
  - TableTop Beamer checks `main` automatically on startup (and via **Settings -> Add-ons -> Check updates**):
    - Commits on `main` that do **not** change `version` (e.g. README or CI fixes) do **not** trigger an update notification.
    - As soon as `version` on `main` differs from the installed version, TableTop Beamer surfaces the update (`v1.0.0 -> v1.1.0`) in the startup update dialog and under **Settings -> Add-ons** — no PR to TableTop Beamer is needed for routine add-on updates.
- **Local Custom GitHub & Local Git Folder Add-ons (for development & private testing):**
  - Under **Settings -> Add-ons -> + Add from GitHub** or **+ Local folder** on localhost, developers can install an add-on directly from a GitHub URL or from any local Git repository folder on their PC (selecting both the folder via the native OS picker and the Git branch from a dropdown) **locally only**.
  - Custom entries are stored exclusively in gitignored `config/extensions.local.json` (blocked from static HTTP access) and never committed to TableTop Beamer. Clicking **Remove** removes the add-on from TableTop Beamer without ever deleting or modifying your local Git repository folder on disk. For private GitHub repositories, TableTop Beamer falls back to local `git` / SSH credentials configured on the host PC.

---

## 6. Validation & Testing Checklist

Before opening a PR to register an add-on (Board Package or SDK Add-on) in `EXTENSION_CATALOG`:

1. Run the validator (auto-detects both Board Package repos and SDK Add-on repos):
   ```bash
   node scripts/validate-addon.mjs <path-to-repo-or-extensions-dir>
   ```
2. **If building a Board Package Add-on (standard board game):**
   - Verify there is **no `index.mjs`** and that `package.json` has `schema: "tt-beamer.board-package.v4"` directly at the repository root alongside `config/boards/assets/...` and `resources/...`.
   - Test adding via **Settings -> Add-ons -> + Add from GitHub** — verify it appears in **Settings -> Board**, updates apply live without restart, and removing cleans up cleanly.
3. **If building an SDK Add-on (custom controls or custom ML/detection model):**
   - Verify all model weights/large assets are published on a public **GitHub Release** of your add-on repository with SHA-256 verification and stored under `extensions/<id>-data/`.
   - Verify local testing via **Settings -> Add-ons -> + Add from GitHub** (`config/extensions.local.json`):
     - Add & install via your GitHub repository URL (no restart).
     - Select your board in **Settings -> Board -> Board** dropdown.
     - Verify header, Dark/Light theme toggle, `Dashboard | Settings` navigation, and `Camera / Projection / Audio` tools stay intact.
     - Switch to **Wargame / RPG** or **Nemesis** and back to your add-on board — verify camera streams, mics, workers, and timers stop cleanly and remount cleanly.
     - Verify `/extensions/<id>/index.mjs` and `/extensions/<id>-data/...` return `404`.
     - Remove / delete under **Settings -> Add-ons** — verify the board disappears from the Boards dropdown, downloaded model weights are deleted, and user settings, non-model data in `extensions/<id>-data/`, and alignment profiles are preserved.
