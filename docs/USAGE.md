# Using TableTop Beamer

Detailed reference for the dashboard + settings UI. For installation see
[INSTALL.md](INSTALL.md); for utility scripts see [UTILITIES.md](UTILITIES.md);
for the high-level overview see the [README](../README.md).

## Contents

- [Cross-platform behavior](#cross-platform-behavior)
- [Aligning the projection](#aligning-the-projection)
  - [Profile toolbar](#profile-toolbar)
  - [Handles around the grid](#handles-around-the-grid)
  - [Right-click menu](#right-click-menu)
  - [Keyboard](#keyboard)
- [Dashboard vs. Settings](#dashboard-vs-settings)
  - [Camera automation & detection areas](#camera-automation--detection-areas)
  - [Link camera effects to another animation](#link-camera-effects-to-another-animation)
- [AI Xeno Player (optional)](#ai-xeno-player-optional)
- [Quick-Mode Tap Action](#quick-mode-tap-action)
- [Cluster pads](#cluster-pads)
- [Settings panel](#settings-panel)
- [Rooms, play areas, clusters](#rooms-play-areas-clusters)
- [Animation editor](#animation-editor)
- [Playback modes](#playback-modes)
- [Live editing & auto-start](#live-editing--auto-start)
- [Built-in animations](#built-in-animations)
- [Sounds](#sounds)
- [Custom assets (GIF / MP4 / audio)](#custom-assets-gif--mp4--audio)
- [Boards](#boards)
- [Export / Import](#export--import)
- [Data layout (where things live on disk)](#data-layout-where-things-live-on-disk)
- [Troubleshooting](#troubleshooting)

---

## Cross-platform behavior

TT-Beamer behaves identically on Linux and Windows from the operator's
perspective. Both launchers (`./start.sh` on Linux, `start.bat` on
Windows) print the same LAN URL banner, open the same dashboard, and
both produce **zero** visible Chrome windows during operation: Linux
uses Xvfb to host the SSR Chromium tab off-screen; Windows 10/11 uses
Chromium's `headless: "new"` mode for the same effect. Process cleanup
on Ctrl+C is reliable on both platforms within 5 seconds. See
[INSTALL.md](INSTALL.md) for platform-specific install notes and the
Windows operator UAT checklist.

---

## Aligning the projection

On the dashboard, open **Projection → Manual align**. A calibration
grid appears on the projector output (`/output/`); drag it until the room
outlines sit exactly on the board.

With a connected board camera, use **Projection → Auto calibrate** on an
empty board. The dashboard applies the saved profile when the run finishes.

A fresh grid starts as a centered rectangle with one horizontal and one
vertical line through the middle — clean enough to see what you're doing,
easy to add more lines wherever you need finer control.

### Profile toolbar

A small **profile toolbar** floats at the top of the projected output during
align mode. Drag it by the chip on the left to move it out of the way of
whatever you're aligning — the position is remembered per profile.

| Toolbar button | What it does |
|---|---|
| `● Profile name` *(or "Unsaved")* | Shows which profile is loaded. The amber dot appears whenever there are unsaved changes. |
| **Save profile** | Saves the current grid into the loaded profile. If no profile is loaded, prompts for a name. |
| **New** | Asks for a name, then loads the default 80%-rectangle layout — perfect starting point for a new alignment. |
| **Load profile…** | Pick a previously saved profile for the current board. |
| **Discard** | Reverts every unsaved change. No confirm modal — quick to redo. |

### Handles around the grid

| Handle / gesture | Visual | What it does |
|---|---|---|
| **Intersection** | Teal circle on every line crossing | Drag a single point freely. Adjacent areas stretch around it. |
| **Line** | The line itself, between intersections | Drag to move that one line; neighbouring lines stay fixed, the bands between them stretch. |
| **Empty area** | — | Click+drag pans the whole grid as a unit (board translation). |
| **Rotate** | Round 🟠 button outside each corner | Rotates the whole grid around its centre. |
| **Scale** | Square teal button further out at each corner | Drags toward / away from the centre to scale the whole grid proportionally. |
| **Squish bar** | Slim teal bar on each outer side | Compresses or stretches the grid along that axis with the **opposite side anchored** — the board doesn't translate, only the area between. |

> **Tip — extreme zoom:** At high zoom the scale handles (⤢) automatically
> flip inward and clamp to the viewport edge so they stay reachable when
> the natural outward position would fall off-screen. Drag math is
> unaffected — dragging a repositioned handle applies the exact same
> transform as dragging from the true corner.

### Right-click menu

The grid is defined by lines (horizontal + vertical); intersections are just
where lines cross. The right-click menu reflects that:

| Right-click on… | You get |
|---|---|
| Empty grid area | *Add horizontal line here* + *Add vertical line here* |
| A line (between intersections) | *Delete this line* + *Add line through this point* |
| An intersection | *Delete vertical line* + *Delete horizontal line* + *Add line through this point* |

The four outer lines (the bounding rectangle) are immutable — they're never
deletable, no matter where you click.

### Keyboard

| Key | Action |
|---|---|
| `Ctrl+Z` / `Cmd+Z` | Undo last grid action |
| `Esc` | Same as **Discard** — revert unsaved changes (does **not** clear the loaded profile) |

---

## Dashboard vs. Settings

Use the **Dashboard** and **Settings** tabs to switch between play and setup.

| View | When you use it | What's there |
|---|---|---|
| **Dashboard** | During the game | Trigger animations, manage what's running, clear all |
| **Settings** | Before the game | Paint room outlines, set up animations, configure boards |

**Camera** opens the live feed and observations on the server PC. The adjacent
**Camera effects** switch controls automatic triggers. **Projection** holds
manual alignment, auto calibration, and **Pi output** (pair, Start fullscreen,
**Refresh browser**, and **Restart Pi**). **Audio** holds voice language,
the **Ambience** switch on supported boards (including camera-driven distant
alien shrieks on Nemesis boards), and — when the AI Xeno Player is enabled —
quick toggles for Xeno sound effects and voice narration.

### Camera automation & detection areas

In **Animation Editor → Camera automation**, every animation (Room, Inside, and Outside) shares the same unified **Trigger mode** selector (follow a detected object, movable object movement, multi-condition room presence, object count / track-meet rules, or track values). Every `Minimum visible object count`
condition exposes a **Detection area** dropdown so board-edge or track tokens
never misfire when misclassified elsewhere on the table:

| Detection area | Behavior |
|---|---|
| **Anywhere on board** *(default)* | Counts matching detections anywhere inside the board boundary. |
| **Time Track only** *(or board track label)* | Counts detections only inside the board's configured `cameraTracks.timeTrack` strip (preconfigured on Nemesis A/B and Nemesis: Lockdown A/B, and used for Lockdown alert and self-destruct triggers). |
| **Selected rooms / zones only** | Counts detections only inside the rooms, corridors, or custom polygons you pick under **Detection rooms / zones** — works on any board without hardcoding. |

On Nemesis: Lockdown, `track-meet` conditions watch the Time Track runner
(`track-marker`) meeting a yellow or red self-destruct marker, and Lockdown
self-destruct fire effects stay confined to rooms while corridors spark and
flicker with independent per-room timing seeds.

### Link camera effects to another animation

In **Animation Editor → Camera automation**, choose **While an object is in the room (multi-condition)**.
Select a **Linked animation** and choose whether the camera effect is allowed
before or after that animation first starts. The object and eligible room
conditions still apply. The link is saved with the board and included in its export.

On Nemesis A and B, detected escape pods start red. Start **Emergency Protocol ·
First Casualty** from the inside animation controls to switch them to green.
The green state lasts after the announcement, including for pods placed later.
**Clear all** resets the link for a new game.

---

## AI Xeno Player *(optional)*

TT-Beamer includes an optional AI module for **Nemesis** and **Nemesis: Lockdown**
(Boards A & B, when playing with normal Intruders) that plays the official
*Xeno Player* variant (Rulebook p. 27) autonomously using your board camera and
an AI model.

> The AI Xeno Player option is shown on Nemesis / Lockdown boards by default
> (and can be hidden under **Settings → AI**), while the AI itself stays **off
> by default** and requires a connected board camera before it can be turned on.
> Viewing the AI's internal thoughts in the Dashboard is **disabled by default**
> and can optionally be unlocked under **Settings → AI** (kept off by default
> for greater unpredictability).

### 1. Enable & run the setup wizard

1. Open **Settings → AI** to open the full-page **AI & Xeno Player** workspace
   (you can also toggle Dashboard visibility or optionally unlock the scrollable
   **AI Thoughts** viewer here).
2. Complete the 3-step setup wizard:
   - **Use an existing AI subscription** (**Google Antigravity**, **Claude Code**,
     or **OpenAI Codex**): TT-Beamer automatically installs the selected CLI with
     live progress and guides you through browser sign-in.
   - **Or enter an API key** (**Anthropic**, **OpenAI**, or **Google Gemini**):
     keys are verified automatically on first entry, stored locally with
     loopback-only access (`config/ai-credentials.local.json`), and executed
     through the corresponding official stateful CLI (`claude --bare`, `codex`,
     or `gemini` — auto-installed by the wizard if missing) so API-key matches
     keep the same persistent multi-turn conversation history as subscription
     sessions.

If you toggle **AI Xeno Player** on from the dashboard before credentials are
configured, TT-Beamer opens a quick dialog linking straight to **Settings → AI**.

### 2. Position the beamed Xeno Hive HUD

When active, the **Xeno Hive HUD** renders 1:1 relative to the calibrated board
(defaulting to the table margin to the left of the board) so it follows your
projection mapping cleanly:

- **Drag** the HUD directly on the dashboard to reposition it; **drag any edge
  or corner handle** to scale it within readable 1080p bounds.
- The **Cluster** rail automatically snaps to the opposite side if you place the
  HUD over it so the two never overlap.
- The HUD uses a pure-black projector background with public hand/discard counts,
  the active Intruder card, and clear action instructions.

### 3. Playing a match

- **Starting / resuming:** Turning **AI Xeno Player** on checks for saved
  sessions on the current board and lets you resume a match or start fresh.
- **Physical Trigger Pad *(optional, on by default)*:** Toggle **Marker Trigger
  Pad on HUD** in **Settings → AI** to enable or disable the physical pad.
  When enabled, TT-Beamer learns the empty table surface inside the pad (click
  **Zero Pad** on the dashboard or **Re-calibrate Empty Trigger Pad** in
  settings whenever lighting or HUD placement changes):
  1. **Drop a red cube** onto the Trigger Pad to start the Xeno turn. A full-board
     scanning sweep runs while the AI analyzes the live camera photo, piece
     detections, and overhead miniature reference sheet.
  2. Other board animations smoothly dim while the chosen card is projected on
     the HUD and movement/attack/effect targets glow directly on the board
     (including Mars Surface Crossroads on Lockdown B).
  3. **Execute the move and lift the cube** to finish the step (or drop the cube
     again on the next turn/round after a Pass).
  4. **Real-card scanning:** When an Intruder card tells you to draw Event or
     Attack cards, lay the physical cards face-up on the projected HUD slots and
     lift the cube (or click **Scan Cards**); TT-Beamer reads them via a 4K
     homography crop and projects the matched card.
  - Disable the Trigger Pad if you prefer driving every step purely via the
    dashboard buttons (**Trigger Xeno Turn**, **Mark Executed**, **Pass**).
- **Playstyles:** Choose **Ruthless** (maximize crew elimination), **Tactical**
  (disciplined pressure), or **Cinematic Horror** (suspenseful pacing) in
  **Settings → AI** — hover or focus the selector for detailed descriptions.
- **Undo / Redo & Chat with Xeno:** Dedicated **Undo** and **Redo** buttons on
  the dashboard let you step backward or forward at any point. Expand **Chat
  with Xeno** to correct a misclassified piece, clarify board state, or ask the
  AI to replay its turn. Expand **GM Debug & AI Thought Log** (loopback-only)
  to review the AI's reasoning log after the game.

### 4. Xeno Audio & optional Voice Narration

Configure audio in **Settings → AI → Xeno Audio & Voice Narration** (synced with
the dashboard **Audio** menu):

- **Xeno Sound Effects:** Bio-scanner hum while thinking, alien shrieks,
  footsteps, door breaches, and action cues.
- **Voice Narration *(off by default)*:** Explains each Xeno action and next
  board step aloud on-the-fly using **Audio → Voice language**. Pick a model
  from the **Voice Model** dropdown — selecting an uninstalled model opens an
  install confirmation dialog that sets up the runtime automatically:
  - **Local GPU:** `Qwen3-TTS 0.6B Fast`, `Chatterbox Multilingual`,
    `Qwen3-TTS 1.7B VoiceDesign` (warm persistent worker with zero-wait turn
    streaming)
  - **Local GPU / CPU:** `Kokoro-82M` (ultra-fast English), `Piper` (lightweight
    offline CPU fallback)
  - **Cloud:** `OpenAI TTS`, `Gemini 2.5 Flash TTS` (uses your configured API key)
  - Use **Test Selected Voice** once a model is installed to preview voice
    profiles before starting a game.

---

## Quick-Mode Tap Action

A small segmented control above the trigger grid governs what a single tap
does:

| Mode | Behavior |
|---|---|
| **Toggle** *(default)* | First tap fires the armed animation, second tap stops it — **except** for `Freeze, reverse on re-trigger` animations (see below). |
| **Clear** | Tapping a room stops every animation in that room. |
| **Select** | Picks the animation to fire next without triggering it. |

When the armed animation is the **Solid color** effect, an inline color picker
appears in the panel so you can change the colour without leaving the
dashboard.

### Tap behavior for play-then-freeze + reverse-on-retrigger animations

Animations configured as **Freeze, reverse on re-trigger** have different
tap semantics in Toggle mode:

- **Tap while playing or frozen** — flips the playback direction
  (forward → reverse, reverse → forward) instead of stopping. The
  direction flip works at any point during playback, not only after the
  animation has reached its frozen state.
- **First frame continuity** — the frozen image holds through the
  direction flip; there is no blank frame during the transition.
- **Stopping** these animations is done via quick-mode **Clear**, or
  from the running animations list — tap-to-stop is intentionally
  disabled for them in Toggle mode.
- **Loop animations** keep the standard tap-to-toggle behavior.

---

## Cluster pads

A column of mini-render-surfaces sits to the **left of the board**, labelled
**Cluster**. Each pad is a tiny "fake room" that:

- Plays the live animation of its cluster inside it (so you can see at a
  glance what's running on each cluster).
- Reacts to taps using the same Tap-Action mode as real rooms.
- Stacks multiple animations like a regular room — fire + scanning + light
  flicker can all run on one cluster simultaneously.
- Scrolls if you have more clusters than fit, with touch-momentum on mobile.

**Re-triggering a cluster** with a `Freeze, reverse on re-trigger` animation
running flips the direction of **every member room**, each from its own
current playback phase. Member rooms that were individually re-triggered
between cluster taps keep their independent phase — the cluster tap does not
force them into sync.

The pads are dashboard-only and not visible in `/output`.

---

## Settings panel

Settings has four subtabs:

| Subtab | Owns |
|---|---|
| **Board** | Rooms, polygons, play areas, clusters, board catalog, zoom, per-board export / import |
| **Animations** | The full-page animation editor |
| **AI** | Full-page **AI & Xeno Player** workspace — Dashboard visibility toggle, 3-step AI Setup Wizard (subscriptions & API keys), Playstyle, Trigger Pad toggle & calibration, and Xeno Audio / Voice Narration models |
| **System** | Global animation-speed multiplier, audio enable + master volume, **Ambience** configuration, **Dashboard preview** FPS/resolution budget, performance settings (incl. adaptive video quality), and **Server Side Rendering** stream tuning — **Video codec** mode (Board-specific / Force H.264 / Force VP9), content-hint (detail / motion / auto), and bitrate cap. In **Board-specific** mode each board uses its own codec (set under Settings → Board); use **Force H.264** if your server has no hardware VP9 encoder (software VP9 only sustains ~15 fps at 1080p and stutters fast effects on `/output/`). |

---

## Rooms, play areas, clusters

| Concept | What it is | When to use |
|---|---|---|
| **Room** | A polygon on the board hosting animations | Any indoor zone you want to flash, fill, or animate |
| **Play Area** | A surface assigned to Outside effects | Inside effects cover the rest of the projection |
| **Cluster** | A named group of rooms | Trigger many rooms at once with one tap |

In **Settings → Board**:

- **Create a room** — type a name, click *Create room*. A small hexagon appears.
- **Edit polygon** — drag the **mint vertex handles**. Double-click an
  **edge midpoint** (gold dot) to insert a vertex. Select a vertex and press
  `Delete` to remove it. The active vertex turns red.
- **Move** — drag inside the polygon.
- **Copy / Paste** — `Ctrl+C` / `Ctrl+V`. Useful for hex grids.
- **Freeze** — lock icon disables drag so you can't accidentally move it
  mid-game.
- **Undo / Redo** — `Ctrl+Z` / `Ctrl+Shift+Z` works across all polygon edits.

Open **Settings → Play areas** to edit the Outside surfaces. Select an area
on the board or in the dropdown to edit its vertices, transform it or delete it.
Use **Draw area** to add coverage, or **Draw cutout** to remove a shape from the
selected area. Another Outside area can still cover a cutout where they overlap.
Inside effects use the remaining surface automatically.

Room labels scale with both the polygon-handle slider and the polygon's own
size, so tiny rooms get tiny labels and large rooms don't blow up.

---

## Animation editor

Open it from the **+** button in any animation panel, or from the
*Settings → Animations* subtab. The editor is a single full-page library
scoped by tab:

| Tab | Where the animation plays |
|---|---|
| **Room** | Inside a specific room polygon |
| **Inside** | Inside the play area (board-wide) |
| **Outside** | Outside the play area (backdrop) |

Each animation definition exposes:

- **Type** — `Effect` (built-in coded), `GIF`, or `Video` (MP4)
- **Source** — built-in name, or a file under `resources/`
- **Sound** — event sound that plays on start (per-definition)
- **Intensity / Speed / Opacity** — per-type tweakable ranges
- **Fade in / out** — optional fade on start and stop; a duration slider
  appears when fade is enabled. Applies to any animation type.
- **Effect-specific controls** *(coded effects)* — each coded effect exposes
  its own settings under a **Coded Settings** section, e.g.
  **Snow**: density, speed, mean flake size, and a **Storm** (blizzard)
  toggle; **City Workers**: count (up to 24), figure size, walk-sway,
  trail intensity, a movable center-exclusion ring, and a **Stronger
  lighting** toggle (brighter, lit figures for the beamer vs. dark
  silhouettes); **Heat**: intensity.
- **Playback configuration** *(GIF and MP4 only)* — see [Playback modes](#playback-modes) below
- **Transform defaults** *(Room only)* — rotation, stretch-to-polygon,
  width / height scale, X / Y offset
- **Color** *(Solid color effect)* — colour swatch picked once at edit time
  (and overridable live from the dashboard panel)
- **Break solid color** *(Hull Flicker / Power Outage)* — when paired with
  a Solid color animation in the same room, the room goes dark during the
  effect's dark phase instead of staying lit underneath.

Editor topbar controls:

- **+ Add** — creates a new animation in the active scope.
- **📋 Copy from another board** — pulls every animation from a chosen
  source board into the current one (skips duplicates by name).
- **Search** — filters the list as you type.
- **Apply / Discard** — Apply saves to the server and pushes to all
  connected clients. Discard reverts.

> Newly image-imported boards start with **no animations**. Use *Copy from
> another board* or **+ Add** to build the library.

**Reorder via drag-and-drop:** grab any row in the library list, drag up
or down, drop where you want it. The new order persists to the server
and propagates to the Tap-Action picker + Dashboard global buttons
immediately.

---

## Playback modes

GIF and MP4 animations expose a **playback configuration** block in the
editor's Defaults card. Both asset types support all modes — MP4 reverse
is pre-computed on the server the first time it is needed (brief one-time
encode per asset, typically 1–5 s depending on file length); GIF reverse
is instantaneous (cursor math, no encoding).

### Initial direction

The **Initial direction** dropdown sets which end of the animation plays
first:

| Option | Behavior |
|---|---|
| **Forward (start to end)** *(default)* | Plays from frame 1 to the last frame. |
| **Reverse (end to start)** | Plays from the last frame back to frame 1. |

This is independent of the *When ended* mode — a reverse-direction loop
plays backwards continuously; a reverse-direction play-then-freeze plays
once backwards and then holds the first frame.

### When ended

The **When ended** dropdown controls what happens after the initial
playthrough completes:

| Option | What happens at end of playback |
|---|---|
| **Loop forever** | Restarts from the beginning continuously. |
| **Disappear** | Removes the animation from the room. |
| **Freeze (re-trigger removes)** | Holds the final frame. Tapping the room again (Toggle mode) removes it. |
| **Freeze, reverse on re-trigger** | Holds the final frame. Re-triggering plays reverse; when reverse ends, see *After reverse on re-trigger* below. |
| **Boomerang (auto forward & reverse)** | Ping-pongs automatically between forward and reverse without any tap. |

When **Freeze, reverse on re-trigger** is selected, a second dropdown
appears:

| After reverse on re-trigger | What happens when reverse completes |
|---|---|
| **Freeze at first frame (manual ping-pong)** | Holds the first frame. Another re-trigger plays forward again — manual ping-pong. |
| **Disappear** | Removes the animation after the reverse playthrough. |

### Editor live preview

The preview in the editor honors the configured mode and direction:
- Non-loop modes restart on every slider or dropdown change so you always
  see a full playthrough of the current settings.
- **Disappear** mode hides the preview canvas at end-of-sequence, mirroring
  what the board will show.
- **Boomerang** ping-pongs the preview cursor through forward then reverse.
- **Reverse** direction walks frames backward in the preview at the same
  speed as the forward setting.

---

## Live editing & auto-start

Tap any animation in the **Active Animations** list (dashboard) to open the
**Live Editor** for that running instance. You can adjust its sliders,
transform, fade, and — for coded effects — its **Coded Settings** in real
time. While the editor is open the changes preview **dashboard-local** only;
they apply to every client (`/output/` included) when you commit:

| Button | What it does |
|---|---|
| **Done** | Applies the current values to all clients for the rest of this run. Does **not** change the saved definition. |
| **Save as default** | Writes the current values into the animation's definition, so every future trigger of that animation starts with them. Also applies + closes like Done. |

**Auto-start animation** — tick this checkbox in the Live Editor and press
**Done** (or **Save as default**) to mark the running animation as a board
default. Default animations **start automatically on every server boot**.
The setting is saved per board into `config/boards/<board-id>.json`
(`defaultAnimations`), so it survives restarts. Untick + Done removes it from
the auto-start set.

---

## Built-in animations

A starter library ships with each pre-shipped board (and is available to
copy into your own boards). Since v1.3.0 the **coded** effects form a single
catalog that is selectable in **every** scope (Room / Inside / Outside); the
"Scope" column below is just where each is most commonly used:

| Name | Engine | Scope |
|---|---|---|
| **Outside Space** | Coded (parallax stars) | Outside |
| **Outside Sandstorm** | MP4 | Outside |
| **Snow** *(with Storm/blizzard mode)* | Coded | Any |
| **City Workers** | Coded | Any |
| **Heat** | Coded | Any |
| **Hull Flicker** | Coded | Inside / Room |
| **Intruder Alert** *(used as "Alarm" in rooms)* | Coded | Inside / Room |
| **Power Outage** | Coded | Inside |
| **Scanning** | Coded | Room |
| **Solid Color** | Coded | Room |
| **Slime** | GIF | Room |
| **Malfunction** | GIF | Room |
| **Fire** | GIF | Room |

Add your own by uploading GIFs / MP4s in the editor — see below.

---

## Sounds

Attach a sound to any animation via the *Sound* dropdown in its editor.
Per-animation volume is in the Live Editor (or as a default in the Room
editor). Global audio enable + master volume lives in **Settings → System**.

---

## Custom assets (GIF / MP4 / audio)

Upload your own GIFs, MP4s, and audio files directly from the
animation editor's source picker — they land under `resources/animations/`
or `resources/sounds/` and become available for every board.

Both GIF and MP4 assets support all playback modes including reverse and
boomerang. For MP4, the server pre-computes a reversed copy on first use
(cached under `resources/.reverse-cache/`); the encode runs once per asset
and subsequent uses are instant. GIF reverse requires no pre-compute.

---

## Adaptive video quality

When many rooms are running MP4 animations simultaneously, the rendering
load from concurrent video decoders can cause frame drops. TT-Beamer
monitors frame rate and automatically switches active videos to a
server-encoded 480p proxy variant when sustained distress is detected,
then recovers to full resolution when load drops.

- **Toggle:** **Settings → System → Adaptive video quality (auto 480p
  on frame drops)** — enabled by default. The setting is per rendering
  client (dashboard, `/output/`, and the SSR tab each have their own
  stored preference).
- **Switching is seamless:** playback position is preserved when switching
  tiers mid-play. Frozen instances do not swap mid-freeze; they pick up
  the current tier on their next phase change.
- **Recovery:** the system returns to full resolution once frame rate is
  healthy and the number of concurrently playing videos drops — designed
  to recover after a burst rather than oscillate.
- **Loop-mode MP4s** are exempt — they share one decoder across all rooms
  using the same asset and do not create N×decoder pressure.

---

## Boards

The **Board** dropdown at the top of *Settings → Board* switches between
boards. Each board has its own:

- Rooms, play areas, clusters
- Animation library (Room / Inside / Outside)
- Sound assignments
- Align-mode calibration profiles
- Default-animation set (auto-started on server boot)
- **Video codec** (H.264 / VP9), used when the global codec mode (Settings →
  System) is "Board-specific". Defaults: Nemesis boards → VP9, Frostpunk →
  H.264, newly imported boards → VP9. Changing the active board's codec
  briefly restarts the render server.

**Importing** a new board:

| Method | When to use |
|---|---|
| **Package (`.zip`)** | A board exported from another TT-Beamer instance — image, animations, calibration, all bundled. Just drop it in. |
| **Image** (JPG / PNG / WEBP) | Starting from scratch with a board photo. The server registers a board with the image as the background; you paint rooms on it yourself. |

**Deleting** a board removes:

- The board JSON
- The board's image (if it lives under `/config/boards/assets/`)
- Any per-board projection-mapping calibration profiles

Shared media — animation GIFs, MP4s, sounds — is *not* deleted, since
other boards may still reference it.

---

## Export / Import

**Export this board** wraps everything needed to reproduce a board
(definition, animation library, referenced GIFs / MP4s / sounds,
calibration profiles, board image) into a single `.zip`.

**Import board package** drops a `.zip` back in. A board with the same id
is overwritten — use the **Rename** field on import to land the package
as a sibling instead.

---

## Data layout (where things live on disk)

Each board's full state lives in **one file**:
`config/boards/<board-id>.json`.

```
config/
├── boards/
│   ├── <board-id>.json             # one file = one board (rooms, fx, ambience, cameraTracks, xenoAi)
│   └── assets/                     # board images
├── global-defaults.json            # truly-global state (audio, animation speed, dashboard preview)
├── projection-profiles.json        # saved alignment grids, keyed by board (local-only)
├── ai-credentials.local.json       # AI provider API keys / verified fingerprints (local-only, 0600)
├── xeno-ai-sessions/               # saved AI Xeno Player matches & thought logs (local-only)
└── xeno-voice-runtime/             # installed local TTS models & venvs (local-only, optional)

resources/
├── animations/                     # shared GIFs + MP4s
├── .reverse-cache/                 # server-encoded reversed MP4 variants (auto-generated)
├── .proxy-cache/                   # server-encoded downscaled proxy MP4 variants (auto-generated)
└── sounds/                         # shared audio files (incl. sounds/xeno/ cues)
```

Deleting a board removes only its entry under `config/boards/`. Shared
media in `/resources/` is left alone.

> `config/projection-profiles.json`, `config/ai-credentials.local.json`,
> `config/xeno-ai-sessions/`, and `config/xeno-voice-runtime/` are **local-only**
> (in `.gitignore`) — calibration, AI credentials, match sessions, and optional
> TTS runtimes stay on your server.

---

## Troubleshooting

### Reading the console logs

TT-Beamer emits permanent `[58]`-prefixed console messages (visible in
the browser's developer tools on both the dashboard and `/output/`) that
explain key playback lifecycle events in real time:

| Log tag | What it reports |
|---|---|
| `[58] re-trigger` | Every room-trigger's phase-advance check — which animation matched, its current phase, mode, and on-retrigger setting. |
| `[58] anim-removed` | Every animation removal, with the reason (`explicit-remove`, `board-mismatch`, or `sustained-absence`) and absence duration. |
| `[58] phase` | Playback phase transitions (forward → frozen-last → reverse → frozen-first, etc.). |
| `[58] src-swap` | Forward ↔ reverse URL swaps for play-then-freeze and boomerang animations. |
| `[58] quality` / `[58] quality-swap` | Adaptive quality tier changes and the position-preserving src swap that goes with them. |
| `[58] quick-toggle` | Every tap on an occupied room — whether the tap was routed to retrigger (direction flip) or stop. |
| `[58] cluster-toggle` / `[58] cluster-retrigger` | Every cluster pad toggle decision and the per-member phase-advance outcome. |
| `[58] anim-absent-start` / `[58] anim-absent-recovered` | Grace-period tracking when a snapshot transiently omits a running animation. |
| `[58] prune-release` | Video element release decisions. |
| `[58] release-video` | Immediately before a video element is released — useful for correlating browser media-load errors. |

These logs fire on events only (never per-frame) and are always on.
When reporting a playback issue, paste the `[58]` lines from the console
— they identify what was removed and why, which phase was active, and
whether a quality switch was in progress.
