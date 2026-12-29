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
   - Always test both **Obsidian Dark** and **Obsidian Light** themes (via the top-right theme toggle).

4. **Strict DOM & CSS Isolation**
   - Wrap all add-on DOM inside a root class `.ttb-addon-<id>` and scope **every** CSS rule to `.ttb-addon-<id>` (never style bare `body`, `*`, `button`, `input`, `select`, `h1`, `h2`, `.panel`, or `#stage`).
   - Prefix or container-scope DOM IDs so they never collide with TableTop Beamer's `#stage`, `#control-panel`, or other add-ons.
   - Load stylesheets via `sdk.loadStylesheet(...)` so TableTop Beamer automatically removes them when switching to another board.

5. **Clean Mount / Unmount Lifecycle**
   - Switching from an add-on board to another board (e.g. Nemesis or Wargame) calls your `unmount()` / `sdk.onCleanup(...)` handlers and aborts `sdk.signal`.
   - On unmount you **must** release webcams, microphones, `setInterval`/`requestAnimationFrame` loops, Web Workers, `EventSource` connections, and projector output streams.
   - Switching back to the add-on board calls `mount(sdk)` again and must restore cleanly without requiring a browser reload.

6. **Board-Scoped Projector Output (`/ssr`)**
   - `/ssr` renders the stream sent to `/output/` (Raspberry Pi, Linux, or Windows projector).
   - Provide an `outputModule` exporting `mount(sdk)` (returning a cleanup function or exporting `unmount()`).
   - TableTop Beamer mounts `outputModule` **only while your add-on's board is active** and unmounts it immediately when the user switches to another board.

7. **Security, Privacy & Data Separation**
   - Add-ons execute inside the local TableTop Beamer Node.js process; catalog entries always pin an exact reviewed 40-character Git commit SHA.
   - Serve **only** static client files inside a dedicated `page/` (or `client/`) directory via `createStaticAssetHandler(...)`. Never expose `index.mjs`, server source files, or `-data/` over HTTP.
   - Restrict hardware/local API routes to localhost using `isLocalRequest(req)`.
   - Store all persistent user/runtime data in `extensions/<id>-data/` (beside `extensions/<id>/`) so updates and uninstalls preserve user settings.
   - Avoid adding new npm dependencies to TableTop Beamer core. Keep large ML weights or differently licensed assets (e.g., AGPL models) outside the main repo with SHA-256 verification and a graceful offline fallback.

---

## 2. Directory Layout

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

  return () => {
    // Stop timers, cameras, mics, workers, EventSources here
  };
}
```

### `/ssr` Output Module (`outputModule`)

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

## 5. Validation & Testing Checklist

Before opening a PR to add an extension to `EXTENSION_CATALOG`:

1. Run the SDK validator:
   ```bash
   node scripts/validate-addon.mjs extensions/<id>
   ```
2. Verify local testing via gitignored `config/extensions.local.json`:
   - Install under **Settings -> Add-ons** (no restart).
   - Select your board in **Settings -> Board -> Board** dropdown.
   - Verify header, Dark/Light theme toggle, `Dashboard | Settings` navigation, and `Camera / Projection / Audio` tools stay intact.
   - Switch to **Wargame / RPG** or **Nemesis** and back to your add-on board — verify webcam/mic/timers stop cleanly and remount cleanly.
   - Verify `/extensions/<id>/index.mjs` and `/extensions/<id>-data/...` return `404`.
   - Remove under **Settings -> Add-ons** — verify the board disappears from the Boards dropdown and `extensions/<id>-data/` is preserved.
