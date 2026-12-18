<div align="center">

<img src="readme-assets/tt-beamer-logo.svg" width="96" height="96" alt="TableTop Beamer logo" />

# TableTop Beamer

<p>
  <a href="https://buymeacoffee.com/mcfredward">
    <img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-ffdd00.svg?logo=buymeacoffee&amp;logoColor=black" alt="Buy me a coffee" />
  </a>
</p>

**Projection mapping for tabletop board games.**

A ceiling-mounted short-throw projector beams animations onto your board —
alarms, fires, lights, intruders, weather, or space backdrops — controlled live
from your phone. Works with any board game; for Nemesis and Nemesis: Lockdown,
an optional board camera adds automatic alignment, piece-reactive effects, and
an optional AI Intruder Player.

[![License: GPL v3](https://img.shields.io/badge/License-GPL_v3-blue.svg)](LICENCE)
[![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Windows%20%7C%20RPi-orange.svg)](#requirements)
[![Node.js](https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Version](https://img.shields.io/badge/version-2.3.0-7c3aed.svg)](CHANGELOG.md)

[Demo videos](#watch-it-in-action) · [Features](#features) · [Nemesis extras](#nemesis-extras-optional) · [Quick start](#quick-start) · [Training data](docs/BOARD-VISION.md)

<br>

<img src="readme-assets/tt-beamer-readme.png" width="760" alt="TableTop Beamer setup showing the USB camera and projector connected to the Raspberry Pi. The Pi sends camera frames to the PC for detection and auto calibration, and the PC streams rendered effects back to the Pi." />

</div>

> [!NOTE]
> This is a hobby project, not a polished commercial product. AI was used
> heavily during development. There will be bugs — feedback and PRs are welcome.

---

## What is it?

TableTop Beamer turns a ceiling-mounted short-throw projector into an animated
layer for physical board games. You draw **rooms** on your board, assign
**animations** (alarms, fires, scanners, weather, GIFs, or MP4s), group rooms
into **clusters**, and trigger everything from your phone during play.

<p align="center">
  <img
    src="readme-assets/example_board.gif"
    width="250"
    alt="Nemesis live camera-reactive tabletop scene: moving a physical fire token from the Hibernatorium to an adjacent room extinguishes the projected fire and ignites it in the new room"
  />
  <img
    src="readme-assets/example_board_frostpunk.gif"
    width="250"
    alt="Frostpunk tabletop scene with projected snowstorm and glowing generator tower"
  />
</p>

### Watch it in action

Click any preview to watch the full demo video and write-up on Reddit:

<table>
  <tr>
    <td align="center" width="50%">
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1yhsgte/update_to_my_animated_nemesis_project_lockdown/">
        <img src="readme-assets/video-thumb-v22-update.jpg" width="380" alt="Watch the v2.2 update video on Reddit" />
      </a>
      <br />
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1yhsgte/update_to_my_animated_nemesis_project_lockdown/"><strong>Current v2.2 update &amp; how it's built</strong></a>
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

Everything runs in two browser views:

- **Control dashboard** (`/`) — open on your phone or tablet to trigger rooms,
  adjust speed, opacity, and volume, and manage active effects.
  <div align="center">
  <img src="./readme-assets/tab_animations.gif" alt="Control dashboard on mobile" />
  </div>
- **Output view** (`/output`) — fullscreen on a Raspberry Pi connected to the
  projector. No controls or menus, only the animations fitted onto your board.
  <div align="center">
  <img src="./readme-assets/output_mode.gif" alt="Fullscreen projector output view" />
  </div>

All open browsers stay in sync through the PC server, so multiple phones or
tablets can control the table at once.

---

## Features

Works with any board game you set up, plus ready-to-use boards out of the box:

- **Pre-shipped boards.** `Nemesis` (Boards A & B), `Nemesis: Lockdown` (Boards
  A & B, with high-resolution board art and editable outside areas), and
  `Frostpunk: The Board Game` are included with rooms and starter animations.
  ([Lockdown A reference](https://awakenrealms.com/images/download/Nemesis_Lockdown/DE/DE_Nemesis_LD_Rulebook_280x280mm_bleed3mm-32-pages.pdf#page=4) ·
  [Lockdown B reference](https://www.nemesisgames.eu/documents/lockdown/Rulebook.pdf#page=31))
- **Browser alignment grid.** Drag, rotate, and scale the projection grid until
  it lines up with your physical board. Profiles are saved per board, and corner
  handles stay reachable inside the screen even when zoomed in far.
  <div align="center">
  <img src="./readme-assets/align_mode.gif" width="75%" alt="Browser alignment grid mode" />
  </div>
- **Phone-friendly interface.** Built for one-thumb control during a game.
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
- **Fades and live tweaking.** Add fade-in/fade-out to any animation, and adjust
  a running built-in effect's settings directly from the Active Animations list
  (with the option to keep the result as the new default).
- **Playback modes.** Any GIF or MP4 can loop, play once, play and freeze on the
  last frame, or bounce back and forth (boomerang). Frozen animations can be
  tapped again to reverse mid-play, or started in reverse. Works for single
  rooms, clusters, inside, and outside areas.
- **Rooms, play areas, and clusters.** Draw custom room outlines and group rooms
  so one tap triggers several areas at once.
  <div align="center">
  <img src="./readme-assets/edit_polygons.gif" width="75%" alt="Room polygon editor" />
  </div>
- **Sound effects and ambience.** Per-animation audio (loop and volume), master
  volume, configurable ambient background audio (including camera-driven alien
  shrieks on Nemesis), and Nemesis announcements in German and English.
- **Movable objects.** Drag pieces like the Lockdown Elevator in the dashboard
  or let the camera track them on the table.
- **Export and import.** Export an entire board (artwork, rooms, animations, and
  sounds) into a single `.zip` file to back up or move to another PC.
- **Raspberry Pi management and live streaming.** Launch `/output/` fullscreen
  on the Pi from **Projection → Pi control** (including browser refresh and Pi
  restart), install GitHub release updates with one click, and automatically
  drop MP4 animations to 480p if frame drops occur (switching back to full
  quality once load drops).

---

## Nemesis Extras (Optional)

Everything in this section is optional and built specifically for **Nemesis**
and **Nemesis: Lockdown** (Boards A & B) using a USB camera above the board.

### Board camera and automatic effects

A USB camera connected to the Raspberry Pi sends photos to your PC, where
everything runs locally (no cloud needed).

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
  `autocalibrated`. Tested on Nemesis (A & B) and Nemesis: Lockdown (A & B).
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

For **Nemesis** and **Nemesis: Lockdown** (Boards A & B, standard Intruders),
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
| **Output device** | Raspberry Pi 4/5 (or a Linux mini PC) connected to the projector |
| **Server PC** | 64-bit Linux (Debian/Ubuntu) or Windows 10/11 PC (Intel or AMD) on the same home network. A dedicated GPU is recommended for camera effects. |
| **Controller** | Phone, tablet, or computer with a modern browser |
| **Board camera (optional)** | 4K (3840 × 2160) or higher USB camera on the Pi, positioned to see the entire board (for Nemesis auto-calibration, camera effects, and AI Intruder Player) |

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

**Adding the Raspberry Pi & camera:** Connect the Pi to the projector and USB
camera, then open **Projection → Pi control** on the server PC. Pair the Pi over
SSH from the dialog, or copy the **Manual setup command** into the Pi terminal.
This opens the projection fullscreen and adds **TT-Beamer Output** to the Pi's
application menu. For Nemesis camera features, clear the board, run
**Projection → Auto calibrate**, and turn on **Camera effects**.

Full setup guide and troubleshooting: [**docs/INSTALL.md**](docs/INSTALL.md).

---

## Documentation

| Guide | Contents |
|---|---|
| [**INSTALL.md**](docs/INSTALL.md) | One-click launcher, manual setup, troubleshooting |
| [**USAGE.md**](docs/USAGE.md) | Projection alignment, dashboard & settings, animation editor, camera triggers, AI Intruder Player, export/import |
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

---

Architecture notes and past design decisions live under `.planning/phases/`.
For bug reports or ideas, open a
[GitHub issue](https://github.com/McFredward/TableTop-Beamer/issues) or message
**McFredward** on Discord.

[GNU General Public License v3.0](LICENCE)
