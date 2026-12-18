<div align="center">

<img src="readme-assets/tt-beamer-logo.svg" width="96" height="96" alt="TableTop Beamer logo" />

# TableTop Beamer

<p>
  <a href="https://buymeacoffee.com/mcfredward">
    <img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-ffdd00.svg?logo=buymeacoffee&amp;logoColor=black" alt="Buy me a coffee" />
  </a>
</p>

**Projection mapping for physical board games, Tabletop RPGs, and wargames.**

A ceiling-mounted short-throw projector turns your physical table into an
interactive surface — controlled live from any phone, tablet, or laptop on your
network. Animate physical **board games** with room effects, weather, alarms,
and camera-reactive triggers, or run **Tabletop RPGs and wargames** with
animated battlemaps, Fog of War, live FX brushes, physical-scale spell
templates, and optional local GPU AI.

[![License: GPL v3](https://img.shields.io/badge/License-GPL_v3-blue.svg)](LICENCE)
[![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Windows%20%7C%20RPi-orange.svg)](#requirements)
[![Node.js](https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Version](https://img.shields.io/badge/version-2.3.0-7c3aed.svg)](CHANGELOG.md)

[What is it?](#what-is-it) · [Tabletop RPGs &amp; Wargames](#tabletop-rpgs--wargames) · [Board Games](#board-games) · [Nemesis extras](#nemesis-extras-optional) · [Quick start](#quick-start) · [Training data](docs/BOARD-VISION.md)

<br>

<img src="readme-assets/tt-beamer-readme.png" width="760" alt="TableTop Beamer setup showing the USB camera and projector connected to the Raspberry Pi. The Pi sends camera frames to the PC for detection and auto calibration, and the PC streams rendered effects back to the Pi." />

</div>

> [!NOTE]
> This is a hobby project, not a polished commercial product. AI was used
> heavily during development. There will be bugs — feedback and PRs are welcome.

---

## What is it?

TableTop Beamer turns a ceiling-mounted short-throw projector into a live visual
layer for real tabletops, built around two dedicated modes inside one app:

| Mode | Best for | What it projects |
|---|---|---|
| **Board Games** | Physical board games (*Nemesis*, *Nemesis: Lockdown*, *Frostpunk*, or any custom board) | Room-fitted animations, weather, alarms, fires, lights, backdrops, and sound — plus optional camera auto-alignment, piece-reactive effects, and an AI Intruder Player for Nemesis |
| **Tabletop RPGs &amp; Wargames** | *D&amp;D*, *Pathfinder*, skirmish games, and tabletop wargaming with real miniatures &amp; 3D terrain | Static or looping video battlemaps, Fog of War, animated FX brushes (fire, ice, blood, arcane, water, poison, smoke), physical-scale measurements &amp; spell templates (inches/cm), terrain cutouts, built-in map discovery, and optional 100% local GPU AI map tools |

<table>
  <tr>
    <td align="center" width="50%">
      <strong>Board Games</strong><br />
      <img
        src="readme-assets/example_board.gif"
        width="235"
        alt="Nemesis live camera-reactive tabletop scene: moving a physical fire token extinguishes the projected fire and ignites it in the new room"
      />
      <img
        src="readme-assets/example_board_frostpunk.gif"
        width="235"
        alt="Frostpunk tabletop scene with projected snowstorm and glowing generator tower"
      />
      <br />
      <sub>Room animations, weather, and camera-reactive effects on physical game boards</sub>
    </td>
    <td align="center" width="50%">
      <strong>Tabletop RPGs &amp; Wargames</strong><br />
      <img
        src="readme-assets/rpg-fog-fx.gif"
        width="235"
        alt="Tabletop RPG battlemap projected onto a real table with physical miniatures, live Fog of War reveal, and painted Fire, Ice, Blood, and Arcane FX"
      />
      <img
        src="readme-assets/rpg-tools-scale.gif"
        width="235"
        alt="Calibrated physical-scale spell radius, cone template, black 3D terrain cutout, and live inch measurement projected onto a real table"
      />
      <br />
      <sub>Battlemaps, Fog of War, live FX brushes, and physical-scale templates under real miniatures</sub>
    </td>
  </tr>
</table>

### How it runs

Everything runs in two synced browser views served from your PC:

- **Control dashboard** (`/`) — open on any phone, tablet, or laptop on your
  network to switch boards or battlemaps, paint fog and effects, trigger room
  animations, and control audio. Includes a **Fullscreen** touch view on both
  mobile and desktop.
- **Output view** (`/output`) — fullscreen on a Raspberry Pi (or secondary
  display) connected to the projector. No controls or menus, only the calibrated
  projection fitted cleanly to your table or board.

All open browsers stay in sync in real time, so a GM on a tablet and players on
phones can interact with the table at the same time.

<p align="center">
  <img src="./readme-assets/rpg-multi-device.gif" width="460" alt="Live-synced tablet dashboard and smartphone fullscreen touch view controlling effects on the same battlemap" />
  <img src="./readme-assets/output_mode.gif" width="270" alt="Fullscreen projector output view" />
</p>

### Watch it in action

Click any preview to watch the full demo videos and write-ups on Reddit:

<table>
  <tr>
    <td align="center" width="50%">
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1yhsgte/update_to_my_animated_nemesis_project_lockdown/">
        <img src="readme-assets/video-thumb-v22-update.jpg" width="380" alt="Watch the v2.2 update video on Reddit" />
      </a>
      <br />
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1yhsgte/update_to_my_animated_nemesis_project_lockdown/"><strong>v2.2 update &amp; how it's built</strong></a>
      <br />
      <sub>Nemesis: Lockdown automation, synthetic 3D training data, dynamic ambience, and the optional AI Intruder Player</sub>
    </td>
    <td align="center" width="50%">
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1yavxyi/my_animated_nemesis_board_now_reacts_to_the/">
        <img src="readme-assets/video-thumb-nemesis-camera.jpg" width="380" alt="Watch the camera-reactive Nemesis video on Reddit" />
      </a>
      <br />
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1yavxyi/my_animated_nemesis_board_now_reacts_to_the/"><strong>Camera-reactive Nemesis board</strong></a>
      <br />
      <sub>Projection reacting automatically to physical tokens, miniatures, and track markers</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <a href="https://www.reddit.com/r/Frostpunk/comments/1uhzu33/i_turned_frostpunk_the_board_game_into_a_live/">
        <img src="readme-assets/video-thumb-frostpunk.jpg" width="380" alt="Watch the Frostpunk board demo video on Reddit" />
      </a>
      <br />
      <a href="https://www.reddit.com/r/Frostpunk/comments/1uhzu33/i_turned_frostpunk_the_board_game_into_a_live/"><strong>Frostpunk: The Board Game</strong></a>
      <br />
      <sub>Projected snowstorm and glowing generator tower on the physical board</sub>
    </td>
    <td align="center" width="50%">
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1ti1x4c/i_turned_nemesis_into_a_live_animated_board_game/">
        <img src="readme-assets/video-thumb-nemesis-original.jpg" width="380" alt="Watch the original Nemesis demo video on Reddit" />
      </a>
      <br />
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1ti1x4c/i_turned_nemesis_into_a_live_animated_board_game/"><strong>Original Nemesis showcase</strong></a>
      <br />
      <sub>First live animated Nemesis table demo</sub>
    </td>
  </tr>
</table>

---

## Tabletop RPGs &amp; Wargames

Switch to the built-in **Wargame / RPG** board to turn your physical gaming
table into a projected battlemap surface for real miniatures and 3D terrain.

### Fog of War &amp; animated FX Brushes

- **Live Fog of War.** Cover the whole map in one tap, reveal rooms as players
  explore, or re-hide explored areas. Supports **Classic** fog and animated
  **Arcane** fog with configurable brush size and softness.
- **Animated FX Brush.** Paint live animated **Fire**, **Ice**, **Water**,
  **Blood**, **Poison**, **Smoke**, and **Arcane** effects directly onto the
  battlemap. Shared brush sliders (Size, Opacity, Hardness) stay consistent as
  you switch between effects, with full **Undo / Redo** support.
- **Live table camera backdrop (optional).** If you have an overhead camera,
  turn on **Live camera** so your physical miniatures appear live behind the
  dashboard canvas — making it effortless to reveal fog or drop effects right
  next to real minis without guessing positions.

<div align="center">
  <img src="./readme-assets/rpg-fog-fx.gif" width="560" alt="Live tabletop recording showing Fog of War reveal, Arcane fog, and Fire, Ice, Blood, and Arcane FX brushes painted around real miniatures" />
</div>

### Physical-scale tabletop tools &amp; 3D terrain cutouts

Calibrate your table's physical width and height (in inches or cm) once under
**Projection → Calibrate**. Every projection fits edge-to-edge on the table, and
every overlay matches real-world dimensions:

- **Measure tool.** Drag between any two points on the table to display the real
  physical distance in **inches** or **cm** right on the projection.
- **Spell &amp; weapon templates.** Place calibrated **Radius** circles (with
  inches/cm selection), **Cone** templates, **Box / Area** zones, **Freehand**
  drawings, **Notes / Labels**, and live **Pings**.
- **3D terrain cutouts.** Mask out areas with a **Cutout** brush or rectangle to
  project pure black over physical 3D buildings, hills, or dungeon walls so they
  stay clean and readable without projected map glare.

<div align="center">
  <img src="./readme-assets/rpg-tools-scale.gif" width="560" alt="Live tabletop recording showing a calibrated 6-inch Radius template, 8-inch Cone, black 3D terrain Cutout, and live inch measurement" />
</div>

### Battlemap Library, looping video maps &amp; online discovery

- **Images and looping videos.** Upload your own JPG, PNG, WebP, MP4, or WebM
  battlemaps, organize them by category, favorite frequently used maps, preview
  videos on hover, and switch cleanly between **Versions** of any map.
- **Built-in Online Discovery.** Search and one-click download thousands of
  community battlemaps directly inside the Battlemap Library from **Dyson
  Logos**, **Dice Grimorium**, and Reddit (`r/battlemaps`, `r/dndmaps`,
  `r/FantasyMaps`, `r/Star_Wars_Maps`, `r/dungeondraft`, including animated
  video maps), or import from a direct URL or custom JSON/GitHub catalog.

<div align="center">
  <img src="./readme-assets/rpg-library-discovery.gif" width="600" alt="Looping animated battlemap projected on the table, Battlemap Library grid with hover video previews, and built-in Reddit battlemap discovery" />
</div>

### Optional 100% local GPU AI (Create, Edit &amp; Animate)

> [!NOTE]
> **Strictly opt-in and runs 100% locally on your own GPU.** Nothing is
> downloaded unless you install a model under **Settings → AI**. No cloud
> subscriptions, no per-image fees, and all generated maps stay on your PC.

- **Battlemap Create with AI.** Describe any scene and generate a fresh
  top-down 2D battlemap directly into your library (`FLUX.2 Klein 4B` or `9B`).
- **Battlemap AI Editor (Inpainting).** Paint a brush or rectangle mask over any
  area of an existing battlemap and describe what should change (e.g., a
  graveyard, crater, or collapsed bridge). Results save non-destructively as new
  map versions so you can switch between original and edited maps anytime
  (`FLUX.2 Klein 4B/9B`, `Qwen-Image-Edit 2511`).
- **Battlemap Animator (Image-to-Video).** Turn static battlemaps into seamless
  looping ambient videos (`Wan 2.2 TI2V-5B`, `Wan 2.2 I2V-A14B`, `LTX-Video
  0.9.5`).
- **Beginner-friendly setup.** Automatic GPU &amp; VRAM check, disk-space
  estimates on every model card, Draft / Balanced / High Detail speed presets,
  and optional customizable system &amp; negative prompts.

<div align="center">
  <img src="./readme-assets/rpg-local-ai.gif" width="600" alt="Local GPU AI inpainting adding a graveyard to a forest battlemap with before/after switching, followed by generating a stone temple map and projecting it onto the table" />
</div>

---

## Board Games

Works with any physical board game you set up, plus ready-to-use boards shipped
out of the box:

- **Pre-shipped boards.** `Nemesis` (Boards A &amp; B), `Nemesis: Lockdown`
  (Boards A &amp; B, with high-resolution board art and editable outside areas),
  and `Frostpunk: The Board Game` are included with rooms and starter
  animations.
  ([Lockdown A reference](https://awakenrealms.com/images/download/Nemesis_Lockdown/DE/DE_Nemesis_LD_Rulebook_280x280mm_bleed3mm-32-pages.pdf#page=4) ·
  [Lockdown B reference](https://www.nemesisgames.eu/documents/lockdown/Rulebook.pdf#page=31))
- **Create any custom board.** Upload a photo or scan of any board game, draw
  your own room polygons, and group rooms into **clusters** so one tap triggers
  multiple areas at once.
  <div align="center">
  <img src="./readme-assets/edit_polygons.gif" width="75%" alt="Room polygon editor" />
  </div>
- **Browser alignment grid.** Drag, rotate, and scale the projection grid until
  it lines up with your physical board. Profiles are saved per board, and corner
  handles stay reachable inside the screen even when zoomed in far.
  <div align="center">
  <img src="./readme-assets/align_mode.gif" width="75%" alt="Browser alignment grid mode" />
  </div>
- **Phone-friendly dashboard &amp; Fullscreen touch control.** Trigger rooms,
  adjust speed, opacity, and volume, and manage active effects from one screen.
  <div align="center">
  <img src="./readme-assets/tab_animations.gif" alt="Control dashboard on mobile" />
  </div>
- **Animation editor.** Combine built-in effects with your own GIF, MP4, and
  audio uploads. Effects are organized into Room, Inside, and Outside lists with
  drag-and-drop sorting.
  <div align="center">
  <img src="./readme-assets/edit_animations.gif" width="75%" alt="Animation editor" />
  </div>
- **Built-in effects.** Generated directly in the browser without video files,
  so they stay sharp at any size and play smoothly: **Snow** and **Snowstorm**
  (density, speed, flake size), **City Workers** (count, size, lighting),
  **Heat**, scanners, alarms, hull flicker, solid color, and parallax space.
- **Fades, live tweaking &amp; playback modes.** Add fade-in/fade-out to any
  animation, tweak running built-in effects live from the Active Animations
  list, and play any GIF or MP4 in loop, play-once, freeze-on-last-frame,
  boomerang, or reverse mode.
- **Sound effects, ambience &amp; movable objects.** Per-animation audio, master
  volume, configurable ambient background audio (including camera-driven alien
  shrieks on Nemesis), Nemesis announcements in German and English, and
  draggable or camera-tracked pieces like the Lockdown Elevator.
- **Board export &amp; import.** Export an entire board (artwork, rooms,
  animations, and sounds) into a single `.zip` file to back up or share.

---

## Shared Platform Features

- **Raspberry Pi management (`Projection → Pi control`).** Pair a Raspberry Pi
  over SSH, launch `/output/` fullscreen on the projector, reload the browser,
  repair HDMI audio, or restart the Pi directly from the dashboard.
- **Live video streaming &amp; adaptive quality.** Renders on your PC and
  streams live to the Pi, automatically stepping busy MP4 room animations down
  to 480p if frame drops occur and restoring full quality once load drops.
- **Unified `Settings → AI` hub.** Organizes all optional AI modules by game
  mode — **Board Games** (*AI Intruder Player* and *Piece Recognition*) and
  **Wargames / RPG** (*Battlemap Animator* and *Battlemap Create &amp; Edit*).
- **One-click updates.** Check and install new GitHub releases straight from the
  dashboard.

---

## Nemesis Extras (Optional)

Everything in this section is optional and built specifically for **Nemesis**
and **Nemesis: Lockdown** (Boards A &amp; B) using a USB camera above the board.

### Board camera &amp; Piece Recognition AI

A USB camera connected to the Raspberry Pi sends photos to your PC, where
recognition runs locally (no cloud needed). You can monitor detector status,
choose the accelerator (CUDA, DirectML, MIGraphX, CoreML, or CPU), and pick or
download any recognition model version under **Settings → AI → Piece
Recognition** (defaults automatically to the **most recent** installed model).

> [!IMPORTANT]
> **All current real Nemesis training and test photos still come from my setup**
> (supplemented by synthetic 3D renders), including my table, camera angle,
> lighting, and projector. Piece recognition may miss or misclassify more pieces
> on other tables. Real photos from your setup help improve it across different
> rooms and lighting.
> [How to contribute camera photos](docs/BOARD-VISION.md#submit-labeled-camera-scenes)

- **Automatic projection calibration.** Clear the board and start auto
  calibration: the projector displays test patterns while the camera fits the
  projection to the printed room outlines automatically and saves it as
  `autocalibrated`. Tested on Nemesis (A &amp; B) and Nemesis: Lockdown (A &amp; B).
  <div align="center">
  <img src="readme-assets/auto-calibration.gif" width="320" alt="Nemesis auto-calibration recording cutting from projected measurement points to the illuminated room outlines" />
  </div>
- **Automatic piece-reactive effects.** The local recognition model detects 24
  piece types — miniatures, tokens, damage cubes, Lockdown power slots, the
  moving Elevator, and the round, time, and self-destruct tracks. Fire,
  malfunction, power, alert, and endgame sequences can trigger automatically. In
  the animation editor, each trigger can watch the whole board, the Time Track
  only, or specific rooms.
- **Live camera inspector.** Open the dashboard on the server PC via `localhost`
  to inspect the live camera feed, zoom in, filter detected pieces by type, and
  check track readings.

![Game observations showing miniatures and tokens on a real Nemesis table and the round counter at 9, 1, and 0](readme-assets/camera-recognition.gif)

*Recorded sequences from a real Nemesis table with live detections under active projection and track readings in the sidebar.*

### AI Intruder Player (Nemesis only, optional)

> [!NOTE]
> **100% optional, Nemesis-only, and turned off by default.** If you prefer
> regular tabletop Nemesis, leave the **AI Intruder Player** switch off — or
> hide it completely under **Settings → AI**. Requires a connected board camera.

For **Nemesis** and **Nemesis: Lockdown** (Boards A &amp; B, standard Intruders),
TT-Beamer includes an optional AI opponent that plays the official *Intruder
Player* variant (Rulebook p. 27) directly on the table:

<div align="center">
  <img src="readme-assets/ai-xeno-player.gif" width="576" alt="Live tabletop demo of the AI Intruder Player: dropping a red cube triggers a projected board scan, the AI highlights Intruder movement and special-effect targets directly on the Nemesis Lockdown board, and scans physical Event cards laid on the table" />
</div>

*Live play on Nemesis: Lockdown: dropping a red cube scans the board, the AI projects its chosen card and highlights Intruder moves directly on the board, and scans physical Event cards placed in the projected slots.*

- **Reads the board and remembers the match.** Combines overhead camera photos,
  detected pieces, and the Intruder/Event card decks across the full game to
  plan legal moves, attacks, and ambushes in three playstyles (*Ruthless*,
  *Tactical*, *Cinematic Horror*).
- **Projected HUD and board highlights.** Position and scale the Intruder HUD
  from the dashboard so it projects next to your board, showing hand/discard
  counts, the active card, spotlight focus, and glowing target rooms or
  corridors (including the Mars Surface Crossroads on Lockdown B).
- **Physical trigger pad and card scanner.** Drop a red cube onto the projected
  pad to start the AI's turn (or trigger turns from the dashboard). When an
  Event or Attack card choice is needed, lay the physical cards into the
  projected slots for the camera to scan.
- **Use your own AI subscription or API key.** A 3-step setup wizard in
  **Settings → AI** connects **Google Antigravity**, **Claude Code**, or
  **OpenAI Codex**, or uses your **Anthropic**, **OpenAI**, or **Google Gemini**
  API key via their official CLI tools (`claude`, `codex`, `gemini`).
- **Audio, optional voice, and table controls.** Includes scan/action sound
  effects, optional spoken narration (local models like Qwen3-TTS, Chatterbox,
  Kokoro, Piper, or OpenAI/Gemini TTS — off by default), **Undo / Redo**, a
  **Chat with Intruder** box for corrections, and session resume after restarts.

Setup and gameplay guide: [**docs/USAGE.md — AI Intruder Player**](docs/USAGE.md#ai-intruder-player-nemesis-only-optional).

---

## Requirements

| Part | What you need |
|---|---|
| **Projector** | Ceiling-mounted short-throw DLP projector |
| **Output device** | Raspberry Pi 4/5 (or a Linux mini PC / second display) connected to the projector |
| **Server PC** | 64-bit Linux (Debian/Ubuntu) or Windows 10/11 PC (Intel or AMD) on the same home network. A dedicated GPU is recommended for Nemesis camera recognition, and a 10+ GB VRAM GPU is required only if you enable the optional local Battlemap AI models. |
| **Controller** | Phone, tablet, or computer with a modern browser |
| **Board camera (optional)** | 4K (3840 × 2160) or higher USB camera on the Pi, positioned to see the entire table (for live RPG table backdrop, auto-calibration, Nemesis piece recognition, and AI Intruder Player) |

**My reference setup:** BenQ TH671ST projector, ONKRON ceiling mount,
Raspberry Pi 5 (8 GB), and an SVPRO IMX678 4K USB camera
(`SV-USB4KCAM678U3-IB(5-50B)`) with a 5–50 mm CS-mount lens.

<p align="center">
  <img src="readme-assets/projector-camera-setup.jpg" width="320" alt="Ceiling-mounted BenQ short-throw projector with a USB board camera on an adjustable arm" />
  <br />
  <em>Projector and board camera in the reference setup.</em>
</p>

---

## Quick start

[Download the latest release](https://github.com/McFredward/TableTop-Beamer/releases/latest)
or clone the repository:

```bash
git clone https://github.com/McFredward/TableTop-Beamer
cd TableTop-Beamer
./start.sh             # Linux
# Windows: double-click start.bat in File Explorer
```

The launcher downloads portable Node.js 22 and required packages automatically
(with one admin/password prompt), starts the server, and opens the dashboard.

It then prints the local network addresses to open on your phone and Raspberry Pi:

```
TT-Beamer is running.
  Dashboard (open on phone/tablet):  http://192.168.x.x:4173/
  Output view (open on the Pi):      http://192.168.x.x:4173/output/
```

**Adding the Raspberry Pi &amp; camera:** Connect the Pi to the projector and USB
camera, then open **Projection → Pi control** on the server PC. Pair the Pi over
SSH from the dialog, or copy the **Manual setup command** into the Pi terminal.
This opens the projection fullscreen and adds **TT-Beamer Output** to the Pi's
application menu.

- **For Tabletop RPGs &amp; Wargames:** Select **Wargame / RPG**, run
  **Projection → Calibrate** with your table dimensions, and open the
  **Battlemap Library** to pick or discover a map.
- **For Nemesis camera features:** Clear the board, run **Projection → Auto
  calibrate**, and turn on **Camera effects** (model selection lives under
  **Settings → AI → Piece Recognition**).

Full setup guide and troubleshooting: [**docs/INSTALL.md**](docs/INSTALL.md).

---

## Documentation

| Guide | Contents |
|---|---|
| [**INSTALL.md**](docs/INSTALL.md) | One-click launcher, manual setup, troubleshooting |
| [**USAGE.md**](docs/USAGE.md) | Projection alignment, dashboard &amp; settings, animation editor, camera triggers, AI Intruder Player, export/import |
| [**UTILITIES.md**](docs/UTILITIES.md) | Optional helper scripts (`loop_video.sh`, `projection_mapper.py`), manual Pi/camera setup, vision overrides, and diagnostics |
| [**BOARD-VISION.md**](docs/BOARD-VISION.md) | Training the camera recognition model and submitting labeled photos |

[Nemesis camera dataset on Hugging Face](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision)

---

## Performance tips

- **Keep `/output/` in the foreground on the Pi.** Chromium slows down
  background tabs, which can cause repeated disconnects. Running fullscreen
  kiosk mode on the projector avoids this.
- **Video stream settings.** Your PC renders the projection and streams it as
  live video to the Raspberry Pi (default: H.264, 1080p, 30 fps source / 60 fps
  stream cap, 16 Mbit/s). In **Settings → Projection**, you can adjust the
  encoder, video codec (per board, **Force H.264**, or **Force VP9**), content
  optimization, smoothing buffer, and max bitrate cap (3 / 10 / 30 Mbit/s) if
  you see stutter. By default, Nemesis uses VP9 and Frostpunk uses H.264.
  **Switch to Force H.264** if fast effects like the Snowstorm stutter —
  software VP9 only reaches ~15 fps unless your PC supports hardware VP9
  encoding.
- **Adaptive video quality.** Enabled by default in **Settings → System**: if
  several MP4 room animations run at once and frames start dropping, TT-Beamer
  temporarily lowers them to 480p and switches back once performance recovers.
  Turn this off if you prefer constant full resolution.
- **Dashboard preview limit.** Under **Settings → System → Dashboard preview**,
  you can cap the preview frame rate and resolution on your phone/PC without
  affecting the projector image.

---

## Known issues

- **Camera recognition is not 100% accurate.** Pieces that are partly hidden or
  washed out by bright projections can be missed or misclassified. In one test
  recording, the round counter was read correctly in 327 of 350 frames.
- **Windows on ARM is not supported** (for example, Snapdragon laptops). The
  internal video-streaming component that sends the projection from your PC to
  the Raspberry Pi does not provide a Windows ARM64 build, so the launcher stops
  with an error message there. Regular 64-bit Windows PCs (Intel or AMD) work
  normally.

---

## Roadmap

- More pre-shipped boards (`Twilight Imperium IV`, `This War of Mine`, …)
- Live editing for clusters (long-press a cluster pad to open it)
- Miniature detection &amp; auto-masking for Tabletop RPG / Wargame tables

---

Architecture notes and past design decisions live under `.planning/phases/`.
For bug reports or ideas, open a
[GitHub issue](https://github.com/McFredward/TableTop-Beamer/issues) or message
**McFredward** on Discord.

[GNU General Public License v3.0](LICENCE)
