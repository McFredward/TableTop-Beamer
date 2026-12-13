# Using TableTop Beamer

Guide to the dashboard, settings, projection alignment, animations, and
Nemesis-specific extras. For setup see [INSTALL.md](INSTALL.md); for helper
scripts and advanced camera options see [UTILITIES.md](UTILITIES.md); for an
overview see the [README](../README.md).

## Contents

- [Dashboard vs. Settings](#dashboard-vs-settings)
- [Aligning the projection](#aligning-the-projection)
  - [Profile toolbar](#profile-toolbar)
  - [Handles around the grid](#handles-around-the-grid)
  - [Right-click menu](#right-click-menu)
  - [Keyboard shortcuts](#keyboard-shortcuts)
- [Triggering animations during play](#triggering-animations-during-play)
  - [Tap action](#tap-action)
  - [Cluster pads](#cluster-pads)
  - [Live editing & auto-start](#live-editing--auto-start)
- [Settings overview](#settings-overview)
- [Rooms, play areas, clusters, and movable objects](#rooms-play-areas-clusters-and-movable-objects)
- [Animation editor](#animation-editor)
  - [Playback modes](#playback-modes)
  - [Built-in animations](#built-in-animations)
  - [Sounds & custom assets](#sounds--custom-assets)
- [Adaptive video quality](#adaptive-video-quality)
- [Boards, export, and import](#boards-export-and-import)
- [Nemesis & Nemesis: Lockdown extras (optional)](#nemesis--nemesis-lockdown-extras-optional)
  - [Camera automation & detection areas](#camera-automation--detection-areas)
  - [Linking camera effects to another animation](#linking-camera-effects-to-another-animation)
  - [AI Intruder Player (Nemesis only, optional)](#ai-intruder-player-nemesis-only-optional)
- [Where files live on disk](#where-files-live-on-disk)
- [Troubleshooting](#troubleshooting)

---

## Dashboard vs. Settings

Use **Dashboard** and **Settings** at the top of the panel to switch between
playing and editing:

| View | When to use it | What you do there |
|---|---|---|
| **Dashboard** | During a game | Trigger animations, tweak running effects, clear all, control camera/projection/audio |
| **Settings** | Before a game | Manage boards, rooms, play areas, movable objects, animations, stream settings, and AI |

Quick tools at the top of the **Dashboard**:

- **Camera** — opens the live camera view and piece detections (on the server PC).
- **Camera effects** — switches automatic camera triggers on or off.
- **Projection** — opens **Manual align**, **Auto calibrate**, and **Pi output**
  (pair your Pi, **Start fullscreen**, **Refresh browser**, **Restart Pi**).
- **Audio** — voice announcement language, **Ambience** toggle on supported
  boards (including camera-driven distant Intruder sounds on Nemesis — turning
  Ambience off stops both), and a separate **AI Intruder Player** section for
  AI turn sound effects and voice narration.

TT-Beamer works the same on Linux and Windows: both launchers (`./start.sh` and
`start.bat`) render the projector video silently in the background (no extra
browser window opens on your desktop) and shut down cleanly within a few seconds
on Ctrl+C.

---

## Aligning the projection

In the dashboard, open **Projection → Manual align**. An alignment grid appears
on the projector output (`/output/`); drag it until the room outlines match your
physical board.

If you have a board camera connected (Nemesis / Nemesis: Lockdown), you can run
**Projection → Auto calibrate** on an empty board instead — TT-Beamer aligns the
projection automatically and activates the saved `autocalibrated` profile.

A fresh manual grid starts as a centered rectangle with one horizontal and one
vertical center line. You can add extra lines anywhere you need finer control.

### Profile toolbar

A floating **profile toolbar** appears at the top of the projector view while
aligning. Drag it by the grip on the left to move it out of the way (its
position is remembered per profile).

| Toolbar button | What it does |
|---|---|
| `● Profile name` *(or "Unsaved")* | Shows the loaded profile. The amber dot indicates unsaved edits. |
| **Save profile** | Saves the grid into the current profile (prompts for a name if none is loaded). |
| **New** | Prompts for a name and starts from the default centered rectangle. |
| **Load profile…** | Switches to another saved profile for the current board. |
| **Discard** | Reverts unsaved changes immediately. |

### Handles around the grid

| Handle / gesture | Visual | What it does |
|---|---|---|
| **Intersection** | Teal circle at each line crossing | Drag one point freely; neighboring cells stretch around it. |
| **Line** | Any line segment between intersections | Drag to shift that entire line while neighboring lines stay put. |
| **Empty area** | — | Click and drag to move the whole grid at once. |
| **Rotate** | Round orange button outside each corner | Rotates the whole grid around its center. |
| **Scale** | Square teal button further out at each corner | Drag toward or away from the center to resize proportionally. |
| **Squish bar** | Slim teal bar on each outer edge | Stretches or compresses the grid from that side while the opposite edge stays anchored. |

**Tip for zoomed-in boards:** If the corner scale handles would fall outside the
screen, they automatically flip inward and stay inside the visible edge so you
can still grab them.

### Right-click menu

| Right-click on… | Menu options |
|---|---|
| Empty area | *Add horizontal line here*, *Add vertical line here* |
| A line (between intersections) | *Delete this line*, *Add line through this point* |
| An intersection | *Delete vertical line*, *Delete horizontal line*, *Add line through this point* |

The four outer border lines cannot be deleted.

### Keyboard shortcuts

| Key | Action |
|---|---|
| `Ctrl+Z` / `Cmd+Z` | Undo last grid edit |
| `Esc` | Same as **Discard** — revert unsaved changes (keeps the loaded profile selected) |
| `Tab` / Arrow keys | Cycle through handles and nudge the active handle by 1 px (`Shift` + Arrow = 10 px) |

---

## Triggering animations during play

### Tap action

The **Tap action** switch in the dashboard controls what happens when you tap a
room on the board:

| Mode | Behavior |
|---|---|
| **Toggle** *(default)* | First tap starts the selected animation; second tap stops it — except for `Freeze, reverse on re-trigger` animations (see below). |
| **Clear** | Tapping a room stops every running animation in that room. |
| **Select** | Selects a room in the Room animation panel without starting an effect. |

When **Solid color** is selected, a color picker appears right inside the panel
so you can change color on the fly.

**Tap behavior for "Freeze, reverse on re-trigger" animations:**
- Tapping again (whether currently playing or frozen) reverses playback
  direction instead of stopping, with no blank frame in between.
- To remove a frozen animation, switch Tap action to **Clear** or remove it from
  **Active animations**.
- Normal looping animations keep standard tap-to-toggle behavior.

### Cluster pads

A scrollable **Cluster** column sits to the left of the board on the dashboard
(not shown on the projector). Each pad previews the live animations running on
that cluster, supports stacking multiple effects, and follows the active Tap
action mode.

Re-triggering a cluster with a `Freeze, reverse on re-trigger` animation flips
the direction of every room in the cluster from its current playback position.

### Live editing & auto-start

Tap any running entry under **Active animations** to open the **Live Editor**.
You can adjust opacity, intensity, speed, volume, **Fade**, **Transform**, and
**Coded Settings** (for built-in effects). While open, changes preview only on
your dashboard until you confirm:

| Button | What it does |
|---|---|
| **Done** | Applies the changes to the projector and all connected devices for this run only. |
| **Discard** | Cancels your live edits. |
| **Save as default for this animation** | Saves the new settings permanently into the animation definition and applies them immediately. |

Tick **Auto-start animation** and click **Done** (or **Save as default for this
animation**) to have that animation start automatically every time TT-Beamer
boots on that board. Untick and click **Done** to remove it from auto-start.

To clear the board, click **Clear All** (tick **Also clear default animations**
if you want to stop auto-started defaults too).

---

## Settings overview

Settings is divided into eight subtabs:

| Subtab | What it manages |
|---|---|
| **Board** | Switch or delete boards, per-board video codec, and **Board packages** (export `.zip`, import `.zip`, or create a board from an image) |
| **Rooms** | Create, rename, freeze, and edit room polygons; create and manage **Clusters** |
| **Play areas** | Draw and edit **Outside** backdrop areas and cutouts (the remaining surface is automatically **Inside**) |
| **Objects** | Create and select movable projection objects (such as the Lockdown Elevator) |
| **Animations** | Full-page animation editor (Room / Inside / Outside) |
| **Projection** | **Projection stream** settings — hardware/software encoder, max bitrate cap (3 / 10 / 30 Mbit/s), video codec (Board-specific / Force H.264 / Force VP9), content optimization, VP9 peak bitrate cap, smoothing buffer, resolution, and FPS |
| **System** | Global animation speed, **Adaptive video quality (auto 480p on frame drops)**, **Audio Settings** (event sounds, master volume, **Ambience**), **Diagnostics** overlay toggle, and **Dashboard preview** FPS/resolution limit |
| **AI** | Full-page **AI Intruder Player** workspace (Nemesis & Nemesis: Lockdown only) |

---

## Rooms, play areas, clusters, and movable objects

| Concept | What it is | Typical use |
|---|---|---|
| **Room** | A polygon drawn on the board | Any room or corridor that hosts local animations |
| **Play Area (Outside)** | Surface assigned to Outside backdrop effects | Space backdrop or Mars terrain around the board (everything else is Inside) |
| **Cluster** | A named group of rooms | Trigger several rooms with one tap |
| **Movable object** | A draggable board piece with its own overlay | Pieces that move around the board, such as the Lockdown Elevator |

### Rooms and clusters

Open **Settings → Rooms**:

- **Create a room:** Expand **Add a room or movable object**, enter a name, pick
  a starter shape (hexagon, triangle, or copy from a play area), and click
  **Create room**.
- **Edit vertices:** Drag the mint corner handles. Double-click a gold edge
  midpoint to insert a corner, or select a corner and press `Delete` to remove
  it. Drag inside a shape to move it.
- **Copy / Paste & Undo:** `Ctrl+C` / `Ctrl+V` duplicates a room (handy for hex
  grids). `Ctrl+Z` / `Ctrl+Shift+Z` undoes/redoes polygon edits.
- **Freeze room:** Tick **Freeze room (not selectable in Dashboard)** so a
  decorative or background polygon cannot be tapped accidentally during play.
- **Clusters:** Under **Cluster management**, name a cluster, select its rooms,
  and click **Create cluster** / **Save cluster**.

### Play areas

Open **Settings → Play areas**. Use **Draw area** to define Outside backdrop regions, **Transform area** to
move/rotate/resize them, and **Draw cutout** to punch a hole out of an area.
Inside effects automatically fill whatever is not covered by an Outside area.

### Movable projection objects

Manage movable pieces under **Settings → Objects** and position them on the **Dashboard**:

- **Moving during play:** Drag a movable object directly on the dashboard board.
  The projector shows its outline while you hold it; release near a highlighted
  snap point to dock it, or drop it freely anywhere. Selecting the object lets
  you run room animations on it. Both Nemesis: Lockdown boards ship with the
  **Elevator** preconfigured with three snap points and **Elevator Light**.
- **Adding or editing objects:** Create one via **Settings → Objects → Create a
  movable object** (or **Settings → Rooms → Add a room or movable object →
  Movable projection object**). Select the object on the dashboard and expand
  **Object placement** to set its artwork, size, snap points (**Add at object
  position**), default start point, and optional camera tracking, then click
  **Keep object edits** and apply changes.
- **Camera tracking:** When **Camera effects** is on and the object is bound to
  a detected class, the object automatically follows the physical piece on the
  table (for example, the Lockdown Elevator keeps its lighting aligned as you
  move it). Dropping the object manually pauses automatic following.

---

## Animation editor

Open the editor from **Settings → Animations** (or the **+** button in a
dashboard animation panel). It organizes animations into three tabs:

| Tab | Where it plays |
|---|---|
| **Room** | Inside a specific room or movable object |
| **Inside** | Across the playable board interior |
| **Outside** | Across the Outside backdrop areas |

Each animation can configure:

- **Type & Source:** `Effect` (built-in), `GIF`, or `Video` (MP4).
- **Sound:** Optional sound played when the animation starts.
- **Intensity / Speed / Opacity** and optional **Fade in / out** duration.
- **Coded Settings** *(built-in effects only)*: Effect-specific options such as
  **Snow** (density, speed, flake size, **Storm** blizzard toggle), **City
  Workers** (count up to 24, size, walk sway, trails, center exclusion ring,
  **Stronger lighting** toggle), and **Heat** (intensity).
- **Playback configuration** *(GIF / MP4)* — see [Playback modes](#playback-modes).
- **Transform defaults** *(Room only)* — rotation, stretch to polygon, scale,
  and X/Y offset.
- **Color** *(Solid color)* and **Break solid color** *(Hull Flicker / Power
  Outage — lets dark flicker phases black out a solid-color room underneath)*.

Topbar controls:
- **+ Add** — creates a new animation in the active tab.
- **Copy from another board** — copies all animations from another board
  (skips duplicates by name). Useful right after importing a new board image.
- **Search** — filters the list.
- **Apply / Discard** — saves changes to the server and updates all open
  clients, or reverts edits.
- **Drag-and-drop reorder:** Drag rows in the list to change the order shown on
  the dashboard.

### Playback modes

GIF and MP4 animations support two independent settings (for MP4s, the server
automatically creates a cached reversed copy the first time reverse playback is
used, which takes 1–5 seconds once):

- **Initial direction:** **Forward (start to end)** or **Reverse (end to start)**.
- **When ended:**
  - **Loop forever** — repeats continuously.
  - **Disappear** — removes the animation when finished.
  - **Freeze (re-trigger removes)** — holds the last frame until tapped again.
  - **Freeze, reverse on re-trigger** — holds the last frame; tapping again
    plays backward, then either **Freezes at first frame (manual ping-pong)** or
    **Disappears**.
  - **Boomerang (auto forward & reverse)** — automatically bounces forward and
    backward continuously.

The editor's live preview reflects all playback modes and directions directly.

### Built-in animations

All built-in coded effects can be used in any tab (Room, Inside, or Outside):

| Name | Type | Common use |
|---|---|---|
| **Outside Space** | Built-in effect (parallax stars) | Outside |
| **Outside Sandstorm** | MP4 | Outside |
| **Snow** *(with Storm blizzard mode)* | Built-in effect | Any |
| **City Workers** | Built-in effect | Any |
| **Heat** | Built-in effect | Any |
| **Hull Flicker** | Built-in effect | Inside / Room |
| **Intruder Alert** *(used as "Alarm" in rooms)* | Built-in effect | Inside / Room |
| **Power Outage** | Built-in effect | Inside |
| **Scanning** | Built-in effect | Room |
| **Solid Color** | Built-in effect | Room |
| **Slime**, **Malfunction**, **Fire** | GIF / MP4 | Room |

### Sounds & custom assets

Upload your own GIFs, MP4s, and audio files directly from the animation editor's
source picker. Uploaded files are stored under `resources/animations/` and
`resources/sounds/` and are shared across all boards.

Per-animation volume can be adjusted in the animation editor or Live Editor;
global audio enable, master volume, and **Ambience** settings live under
**Settings → System → Audio Settings**.

---

## Adaptive video quality

When several rooms play non-looping MP4 animations at the same time, TT-Beamer
monitors playback smoothness and temporarily switches active videos to a 480p
version if frame drops occur, keeping playback in sync and switching back to
full resolution once load drops.

- Toggle it under **Settings → System → Adaptive video quality (auto 480p on
  frame drops)** (on by default; saved per browser).
- Looping MP4s share one decoder across rooms and are unaffected.

---

## Boards, export, and import

Switch or manage boards under **Settings → Board**. Each board stores its own
rooms, play areas, clusters, movable objects, animations, sound assignments,
alignment profiles, auto-start defaults, and **Video codec** (Nemesis and newly
imported boards default to VP9; Frostpunk defaults to H.264).

Under **Settings → Board → Board packages**:

- **Download package:** Exports the current board (image, rooms, animations,
  referenced GIFs/MP4s/sounds, and calibration profiles) into one `.zip` file.
- **Import package:** Upload a `.zip` package from another TT-Beamer setup. Use
  the **Board name** field if you want to import it under a different name
  instead of overwriting an existing board.
- **From image:** Upload a JPG, PNG, or WEBP photo of any board game to start a
  new board from scratch (then draw rooms under **Settings → Rooms** and add or
  copy animations under **Settings → Animations**).

Deleting a board removes the board file, its board image, and its alignment
profiles, while keeping shared media in `resources/` intact for other boards.

---

## Nemesis & Nemesis: Lockdown extras (optional)

Everything in this section applies specifically to **Nemesis** and **Nemesis:
Lockdown** (Boards A & B) with a connected board camera.

### Camera automation & detection areas

In **Settings → Animations → Camera automation**, every animation (Room, Inside,
and Outside) can be driven automatically by detected pieces or tracks: follow a
detected object, react to a movable object, multi-condition room presence,
object counts, track values, or a track marker meeting another marker (used on
Lockdown when the Time Track marker reaches a yellow or red self-destruct
marker).

Every **Minimum visible object count** condition includes a **Detection area**
dropdown so tokens elsewhere on the table do not trigger false alarms:

| Detection area | Behavior |
|---|---|
| **Anywhere on board** *(default)* | Counts matching pieces anywhere inside the board boundary. |
| **Time Track only** *(or board track label)* | Counts pieces only along the board's Time Track strip (preconfigured on Nemesis A/B and Lockdown A/B). |
| **Selected rooms / zones only** | Counts pieces only inside specific rooms, corridors, or zones you choose. |

### Linking camera effects to another animation

In **Camera automation**, choose **While an object is in the room
(multi-condition)** and pick a **Linked animation** to allow a camera effect
only before or after that animation has started for the first time.

For example, on Nemesis A and B, detected escape pods start red and switch to
green once **Emergency Protocol · First Casualty** is triggered from the Inside
animation controls. Clicking **Clear All** resets linked states for a new game.

### AI Intruder Player (Nemesis only, optional)

TT-Beamer includes an optional AI opponent for **Nemesis** and **Nemesis:
Lockdown** (Boards A & B, standard Intruders) based on the official *Intruder
Player* variant (Rulebook p. 27).

> The AI Intruder Player starts **off by default** (and can be hidden completely
> under **Settings → AI**) and requires a connected board camera. Showing the
> AI's internal thoughts on the dashboard is also **off by default** so its
> moves stay unpredictable (can be enabled in **Settings → AI**).

#### 1. Setup wizard (`Settings → AI`)

1. Open **Settings → AI** to access the **AI Intruder Player** workspace.
2. Follow the 3-step setup wizard:
   - **Use an existing AI subscription** (**Google Antigravity**, **Claude Code**,
     or **OpenAI Codex**): TT-Beamer installs the required tool automatically
     and guides you through signing in.
   - **Or enter an API key** (**Anthropic**, **OpenAI**, or **Google Gemini**):
     keys are verified automatically, stored locally on the server PC only
     (`config/ai-credentials.local.json`), and connected through the matching
     official CLI tool (`claude`, `codex`, or `gemini`) so the AI keeps full
     memory of the match across turns.

Turning **AI Intruder Player** on from the dashboard before setup completes
opens a shortcut straight to **Settings → AI**.

#### 2. Position the projected Intruder Hive HUD

When active, the **Intruder Hive HUD** projects next to your board (by default
to the left) and moves with your alignment profile:

- **Drag** the HUD on the dashboard to reposition it; drag any edge or corner
  handle to resize it.
- If you place it over the **Cluster** rail, the Cluster rail automatically
  moves to the opposite side so they never overlap.
- The HUD displays public hand/discard counts, the active Intruder card, and
  clear instructions on a pure-black background.

#### 3. Playing a match

- **Start or resume:** Turning **AI Intruder Player** on checks for saved
  sessions on the current board so you can resume a paused match or start fresh.
- **Physical Trigger Pad *(optional, on by default)*:** Enable or disable
  **Marker Trigger Pad on HUD** in **Settings → AI**. Whenever lighting or HUD
  placement changes, click **Zero Pad** on the dashboard (or **Re-calibrate
  Empty Trigger Pad** in settings) so the camera learns the empty table surface:
  1. **Drop a red cube** onto the Trigger Pad to start the Intruder turn. A
     board scan runs while the AI inspects the live camera photo and detected
     pieces.
  2. Other animations dim while the chosen card appears on the HUD and target
     rooms or corridors light up directly on the board (including Mars Surface
     Crossroads on Lockdown B).
  3. **Carry out the move and lift the cube** to finish the step.
  4. **Physical card scanner:** When a card asks for Event or Attack cards, lay
     the physical cards face-up in the projected HUD slots and lift the cube (or
     click **Scan Cards**) so the camera reads and projects the matching card.
  - Prefer no cube? Disable the Trigger Pad and use the dashboard buttons
    (**Trigger Intruder Turn**, **Mark Executed**, **Pass**) instead.
- **Playstyles:** Pick **Ruthless** (aggressive elimination), **Tactical**
  (disciplined pressure), or **Cinematic Horror** (suspenseful pacing) in
  **Settings → AI**.
- **Undo / Redo & Chat with Intruder:** Step backward or forward with **Undo** /
  **Redo**, or expand **Chat with Intruder** to correct a misread piece or
  replay a turn. After a game, **GM Debug & AI Thought Log** (accessible on the
  server PC only) lets you review the AI's reasoning.

#### 4. Intruder AI Audio & optional Voice Narration

Configure audio under **Settings → AI → Intruder AI Audio & Voice Narration**
(synced with the **AI Intruder Player** section in the dashboard **Audio**
menu):

- **Intruder AI Sound Effects:** Scanner hum, Intruder shrieks, footsteps, door
  breaches, and action cues during AI turns (independent of **Ambience**).
- **Voice Narration *(off by default)*:** Reads each Intruder action aloud in
  the language set under **Audio → Voice language**. Picking an uninstalled
  model in **Voice Model** offers to install it automatically:
  - **Local GPU:** `Qwen3-TTS 0.6B Fast`, `Chatterbox Multilingual`,
    `Qwen3-TTS 1.7B VoiceDesign`
  - **Local GPU / CPU:** `Kokoro-82M` (fast English), `Piper` (lightweight
    offline CPU option)
  - **Cloud:** `OpenAI TTS`, `Gemini 2.5 Flash TTS` (uses your API key)
  - Click **Test Selected Voice** to preview an installed voice before playing.

---

## Where files live on disk

Each board is stored in one file: `config/boards/<board-id>.json`.

```
config/
├── boards/
│   ├── <board-id>.json             # board layout, rooms, animations, camera & AI settings
│   └── assets/                     # board images
├── global-defaults.json            # global settings (audio, speed, stream, preview)
├── projection-profiles.json        # saved alignment grids per board (local only)
├── ai-credentials.local.json       # saved AI keys (local only, private permissions)
├── xeno-ai-sessions/               # saved AI Intruder matches & logs (local only)
└── xeno-voice-runtime/             # optional local voice models (local only)

resources/
├── animations/                     # shared GIFs and MP4s
├── .reverse-cache/                 # cached reversed MP4s (safe to delete)
├── .proxy-cache/                   # cached 480p MP4s (safe to delete)
└── sounds/                         # shared sound files
```

Local calibration profiles, AI credentials, match sessions, and voice models are
ignored by Git and stay strictly on your PC.

---

## Troubleshooting

- **Stuttering video or low frame rate on the projector:** Open
  **Settings → Projection → Advanced stream options** and set **Video codec** to
  **Force H.264** (or raise **Receiver smoothing buffer** to 30–100 ms on Wi-Fi).
- **Board camera not showing up:** Confirm the Pi is paired under
  **Projection → Pi output** and check `http://127.0.0.1:4173/api/camera/status`
  on the server PC. See [UTILITIES.md — Board camera](UTILITIES.md#board-camera)
  for manual Pi setup options.
- **Reporting a playback bug:** Open your browser's developer console (`F12` →
  Console), filter by `[58]`, and include those lines in your GitHub issue. Full
  diagnostic flags and endpoints are listed in
  [UTILITIES.md — Advanced diagnostics](UTILITIES.md#advanced-diagnostics).
