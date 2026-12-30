<div align="center">

<img src="readme-assets/tt-beamer-logo.svg" width="96" height="96" alt="TableTop Beamer logo" />

<h1>TableTop Beamer<br><sub><sub>Projection mapping for physical board games, Tabletop RPGs, and wargames.</sub></sub></h1>

[![License: GPL v3](https://img.shields.io/badge/License-GPL_v3-blue.svg)](LICENCE)
[![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Windows%20%7C%20RPi-orange.svg)](#requirements)
[![Node.js](https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Version](https://img.shields.io/badge/version-2.5.0-7c3aed.svg)](CHANGELOG.md)

<p>
  <a href="https://buymeacoffee.com/mcfredward">
    <img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-ffdd00.svg?logo=buymeacoffee&amp;logoColor=black" alt="Buy me a coffee" />
  </a>
</p>

Project live animations, battlemaps, Fog of War, and effects onto your table
with a ceiling projector — controlled from any phone, tablet, or laptop.

[What is it?](#what-is-it) · [Add-ons &amp; SDK](#add-ons--sdk) · [Tabletop RPGs &amp; Wargames](#tabletop-rpgs--wargames) · [Board Games](#board-games) · [Nemesis extras](#nemesis-extras-optional) · [Quick start](#quick-start) · [Training data](docs/BOARD-VISION.md)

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

| Mode | Use case | Highlights |
|---|---|---|
| **Board Games** | Physical boards (*Nemesis*, *Frostpunk*, or any custom board) | Room effects, weather, alarms, sound, optional camera automation |
| **Tabletop RPGs &amp; Wargames** | Miniatures &amp; 3D terrain (*D&amp;D*, *Pathfinder*, skirmish) | Battlemaps, Fog of War, FX brushes, scale tools, optional local AI |

**Board Games**

<table>
  <tr>
    <td align="center" width="50%">
      <img
        src="readme-assets/example_board.gif"
        width="230"
        alt="Nemesis live camera-reactive tabletop scene: moving a physical fire token extinguishes the projected fire and ignites it in the new room"
      />
      <br />
      <sub><strong>Nemesis</strong><br />Camera-reactive fire and room effects</sub>
    </td>
    <td align="center" width="50%">
      <img
        src="readme-assets/example_board_frostpunk.gif"
        width="230"
        alt="Frostpunk tabletop scene with projected snowstorm and glowing generator tower"
      />
      <br />
      <sub><strong>Frostpunk</strong><br />Projected snowstorm and glowing generator</sub>
    </td>
  </tr>
</table>

**Tabletop RPGs &amp; Wargames**

<table>
  <tr>
    <td align="center" width="50%">
      <img
        src="readme-assets/rpg-fog-fx.gif"
        width="380"
        alt="Tabletop RPG battlemap projected onto a real table with physical miniatures, live Fog of War reveal, and painted Fire, Ice, Blood, and Arcane FX"
      />
      <br />
      <sub><strong>Fog of War &amp; FX Brush</strong><br />Live fog and effects around real miniatures</sub>
    </td>
    <td align="center" width="50%">
      <img
        src="readme-assets/rpg-tools-scale.gif"
        width="380"
        alt="Calibrated physical-scale spell radius, cone template, black 3D terrain cutout, and live inch measurement projected onto a real table"
      />
      <br />
      <sub><strong>Physical-scale tools</strong><br />Real inch/cm templates, cutouts, and ruler</sub>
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

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./readme-assets/tab_animations.gif" width="380" alt="Control dashboard view" />
      <br />
      <sub><strong>Control dashboard</strong> (<code>/</code>)</sub>
    </td>
    <td align="center" width="50%">
      <img src="./readme-assets/output_mode.gif" width="380" alt="Fullscreen projector output view" />
      <br />
      <sub><strong>Projector output</strong> (<code>/output</code>)</sub>
    </td>
  </tr>
</table>

All open browsers stay in sync in real time, so a GM on a tablet and players on
phones can interact with the table at the same time:

<div align="center">
  <img src="./readme-assets/rpg-multi-device.gif" width="600" alt="Live-synced tablet dashboard and smartphone fullscreen touch view controlling effects on the same battlemap" />
  <br />
  <sub><em>Live-synced tablet dashboard and smartphone fullscreen touch view over local Wi-Fi.</em></sub>
</div>

### Watch it in action

Click any preview to watch the full demo videos and write-ups on Reddit:

<table>
  <tr>
    <td align="center" width="50%">
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1yhsgte/update_to_my_animated_nemesis_project_lockdown/">
        <img src="readme-assets/video-thumb-v22-update.jpg" width="360" alt="Watch the v2.2 update video on Reddit" />
      </a>
      <br />
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1yhsgte/update_to_my_animated_nemesis_project_lockdown/"><strong>v2.2 update &amp; how it's built</strong></a>
      <br />
      <sub>Lockdown automation, 3D training data,<br />ambience, and AI Intruder Player</sub>
    </td>
    <td align="center" width="50%">
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1yavxyi/my_animated_nemesis_board_now_reacts_to_the/">
        <img src="readme-assets/video-thumb-nemesis-camera.jpg" width="360" alt="Watch the camera-reactive Nemesis video on Reddit" />
      </a>
      <br />
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1yavxyi/my_animated_nemesis_board_now_reacts_to_the/"><strong>Camera-reactive Nemesis board</strong></a>
      <br />
      <sub>Projection reacting automatically to<br />physical tokens, miniatures, and tracks</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <a href="https://www.reddit.com/r/Frostpunk/comments/1uhzu33/i_turned_frostpunk_the_board_game_into_a_live/">
        <img src="readme-assets/video-thumb-frostpunk.jpg" width="360" alt="Watch the Frostpunk board demo video on Reddit" />
      </a>
      <br />
      <a href="https://www.reddit.com/r/Frostpunk/comments/1uhzu33/i_turned_frostpunk_the_board_game_into_a_live/"><strong>Frostpunk: The Board Game</strong></a>
      <br />
      <sub>Projected snowstorm and glowing<br />generator tower on the physical board</sub>
    </td>
    <td align="center" width="50%">
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1ti1x4c/i_turned_nemesis_into_a_live_animated_board_game/">
        <img src="readme-assets/video-thumb-nemesis-original.jpg" width="360" alt="Watch the original Nemesis demo video on Reddit" />
      </a>
      <br />
      <a href="https://www.reddit.com/r/NemesisCrew/comments/1ti1x4c/i_turned_nemesis_into_a_live_animated_board_game/"><strong>Original Nemesis showcase</strong></a>
      <br />
      <sub>First live animated Nemesis table demo</sub>
    </td>
  </tr>
</table>

---

## Add-ons &amp; SDK

TableTop Beamer ships slim with no hardcoded boards or bundled game media.
Install ready-to-use games and modes with one click from the built-in
**Add-on Store** (**Settings → Add-ons**), filter or pin favorites, and receive
automatic update notifications whenever an add-on bumps its version on `main`:

| Official Add-on | Type | Highlights |
|---|---|---|
| [**Wargame / RPG**](https://github.com/McFredward/tt-beamer-addon-wargame) | SDK Add-on | Full-table calibration, Fog of War, WebGL2 FX brushes, rulers, terrain cutouts, Battlemap Library, optional local GPU AI |
| [**Nemesis &amp; Nemesis Lockdown**](https://github.com/McFredward/tt-beamer-addon-nemesis) | SDK Add-on | All 4 boards (Nemesis A/B, Lockdown A/B), animations, ship ambience, local camera piece recognition (weights on add-on Releases), optional AI Intruder Player |
| [**Frostpunk**](https://github.com/McFredward/tt-beamer-addon-frostpunk) | Board Package | Mapped hex zones, generator heat glow, snowstorm overlays, and sound effects (hot-installs with zero code) |

### Building your own add-on

You can also add any custom GitHub repository or local Git folder directly from
the **Add Custom** tab in the Add-on Store. Two packaging formats are supported
(see [**docs/addon-sdk.md**](docs/addon-sdk.md)):

- **Board Package (zero code):** For standard board games with board artwork,
  rooms, play areas, animations, and audio. Export your board via **Settings →
  Board → Export Board (`.zip`)** and host the extracted files on GitHub.
  Installs and updates live without restarting the server.
- **Add-on SDK (`index.mjs`):** For games that need custom dashboard controls,
  custom `/ssr` projector overlays, custom game engines, or local camera / AI
  models (with weights hosted on your repository's GitHub Releases).

---

## Tabletop RPGs &amp; Wargames

Install the **Wargame / RPG** add-on from the Add-on Store (**Settings →
Add-ons**) and select it under **Boards** to project battlemaps under real
miniatures and 3D terrain:

- **Fog of War &amp; FX Brush.** Classic or animated Arcane fog, plus live
  **Fire**, **Ice**, **Water**, **Blood**, **Poison**, **Smoke**, and
  **Arcane** brushes with Undo / Redo.
- **Physical-scale tools.** Calibrate your table size once for real-world
  **inches / cm** measurements, **Radius**, **Cone**, **Box**, **Freehand**,
  **Notes**, and **Pings**.
- **3D terrain cutouts.** Mask out areas in black so projected light stays off
  physical buildings and terrain.
- **Live camera backdrop (optional).** Show the overhead camera feed behind the
  dashboard so you see physical miniatures while placing fog and effects.
- **Battlemap Library &amp; Discovery.** Static images, looping videos, map
  versions, built-in search for **Dyson Logos**, **Dice Grimorium**, and
  **Lemmy Battlemaps**, custom JSON / GitHub catalogs, plus direct browser
  shortcuts for `r/battlemaps` and `r/animatedbattlemaps` (drag &amp; drop or
  paste an image URL straight into the Library).
- **Optional local GPU AI (`Settings → AI`).** Opt-in and runs locally on your
  PC: generate new battlemaps, paint inpainting edits as new versions
  (`FLUX.2 Klein`, `Qwen-Image-Edit`), or animate maps into loops (`Wan 2.2`,
  `LTX-Video`).

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./readme-assets/rpg-library-discovery.gif" width="380" alt="Looping animated battlemap projected on the table, Battlemap Library grid with hover video previews, and online battlemap discovery" />
      <br />
      <sub><strong>Battlemap Library &amp; Discovery</strong><br />Video maps, versions, and online catalogs</sub>
    </td>
    <td align="center" width="50%">
      <img src="./readme-assets/rpg-local-ai.gif" width="380" alt="Local GPU AI inpainting adding a graveyard to a forest battlemap with before/after switching, followed by generating a stone temple map and projecting it onto the table" />
      <br />
      <sub><strong>Optional Local GPU AI</strong><br />Inpainting and map generation on your PC</sub>
    </td>
  </tr>
</table>

---

## Board Games

Works with any physical board game you set up, plus ready-to-use game add-ons
installable from the Add-on Store:

- **Installable board add-ons.** `Nemesis` (Boards A &amp; B), `Nemesis:
  Lockdown` (Boards A &amp; B, with high-resolution board art and editable
  outside areas), and `Frostpunk: The Board Game` can be installed with one
  click via **Settings → Add-ons**, complete with rooms and starter animations.
  ([Lockdown A reference](https://awakenrealms.com/images/download/Nemesis_Lockdown/DE/DE_Nemesis_LD_Rulebook_280x280mm_bleed3mm-32-pages.pdf#page=4) ·
  [Lockdown B reference](https://www.nemesisgames.eu/documents/lockdown/Rulebook.pdf#page=31))
- **Create any custom board.** Upload a photo or scan of any board game, draw
  your own room polygons, and group rooms into **clusters** so one tap triggers
  multiple areas at once.
- **Browser alignment grid.** Drag, rotate, and scale the projection grid until
  it lines up with your physical board. Profiles are saved per board, and corner
  handles stay reachable inside the screen even when zoomed in far.
- **Animation editor &amp; built-in effects.** Combine built-in procedural
  effects (**Snow**, **Snowstorm**, **City Workers**, **Heat**, scanners,
  alarms, hull flicker, solid color, parallax space) with your own GIF, MP4, and
  audio uploads organized into Room, Inside, and Outside lists.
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

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./readme-assets/align_mode.gif" width="380" alt="Browser alignment grid mode" />
      <br />
      <sub><strong>Browser alignment grid</strong><br />Fit projection to any physical board</sub>
    </td>
    <td align="center" width="50%">
      <img src="./readme-assets/edit_polygons.gif" width="380" alt="Room polygon editor" />
      <br />
      <sub><strong>Room polygon editor</strong><br />Trace rooms, play areas, and clusters</sub>
    </td>
  </tr>
</table>

<div align="center">
  <img src="./readme-assets/edit_animations.gif" width="600" alt="Animation editor" />
  <br />
  <sub><em>Animation editor — combine built-in procedural effects with custom GIF, MP4, and audio files.</em></sub>
</div>

---

## Nemesis Extras (Optional)

Everything in this section is optional and included in the **Nemesis &amp;
Nemesis Lockdown** add-on (installable from **Settings → Add-ons**) for
**Nemesis** and **Nemesis: Lockdown** (Boards A &amp; B) using a USB camera
above the board.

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

<div align="center">
  <img src="readme-assets/camera-recognition.gif" width="760" alt="Game observations showing miniatures and tokens on a real Nemesis table and the round counter at 9, 1, and 0" />
  <br />
  <sub><em>Recorded sequences from a real Nemesis table with live detections under active projection and track readings in the sidebar.</em></sub>
</div>

### AI Intruder Player (Nemesis only, optional)

> [!NOTE]
> **Optional and Nemesis-only.** If you prefer
> regular tabletop Nemesis, leave the **AI Intruder Player** switch off — or
> hide it completely under **Settings → AI**. Requires a connected board camera.

For **Nemesis** and **Nemesis: Lockdown** (Boards A &amp; B, standard Intruders),
TT-Beamer includes an optional AI opponent that plays the official *Intruder
Player* variant (Rulebook p. 27) directly on the table:

<div align="center">
  <img src="readme-assets/ai-xeno-player.gif" width="600" alt="Live tabletop demo of the AI Intruder Player: dropping a red cube triggers a projected board scan, the AI highlights Intruder movement and special-effect targets directly on the Nemesis Lockdown board, and scans physical Event cards laid on the table" />
  <br />
  <sub><em>Live play on Nemesis: Lockdown: dropping a red cube scans the board, the AI projects its chosen card and highlights Intruder moves directly on the board, and scans physical Event cards placed in the projected slots.</em></sub>
</div>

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
  Kokoro, Piper, or OpenAI/Gemini TTS), **Undo / Redo**, a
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

**Why DLP?** DLP mirrors deflect light away on black pixels, so black projects
almost no light onto the table — only the chosen areas are actually lit, which
is what makes projected effects stand out on physical board games (unlike
typical LCD projectors).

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

**Output &amp; camera (Raspberry Pi, Linux PC, or Windows PC):** Open
**Projection → Output &amp; camera** on the server PC. Click **Use camera on this PC**
to run both `/output/` and the board camera directly on the same Windows or Linux
machine, pair a Raspberry Pi / Linux PC over SSH, or copy the **Manual setup
command** for Linux or Windows (PowerShell).

- **Install games &amp; modes:** Open **Settings → Add-ons** to install
  **Wargame / RPG**, **Nemesis &amp; Nemesis Lockdown**, **Frostpunk**, or a
  community add-on (or create your own board under **Settings → Board**).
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
| [**addon-sdk.md**](docs/addon-sdk.md) | Building Board Package add-ons (zero code) and full SDK add-ons with custom controls, `/ssr` overlays, and GitHub Release ML models |
| [**UTILITIES.md**](docs/UTILITIES.md) | Optional helper scripts (`loop_video.sh`, `projection_mapper.py`), manual Pi/camera setup, vision overrides, and diagnostic log bundles |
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
- **Adaptive video quality.** In **Settings → System**: if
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

- More official &amp; community add-ons (`Twilight Imperium IV`, `This War of Mine`, …)
- Live editing for clusters (long-press a cluster pad to open it)
- Miniature detection &amp; auto-masking for Tabletop RPG / Wargame tables

---

For bug reports or ideas, open a
[GitHub issue](https://github.com/McFredward/TableTop-Beamer/issues) (attach the
`.zip` archive from **Settings → System → Diagnostics → Download Diagnostic
Logs**) or message **McFredward** on Discord.

---

## License &amp; Third-Party Assets

The TableTop Beamer source code and original assets are licensed under the
[GNU General Public License v3.0](LICENCE).

TableTop Beamer is an unofficial, non-commercial fan project meant to be used
with physical copies of the respective board games, and is not affiliated with
or endorsed by any publisher. Game-specific board and card artwork lives in the
respective standalone add-on repositories. All trademarks, board artwork, and
card artwork remain the sole property of their respective rights holders,
including **Awaken Realms** (*Nemesis*, *Nemesis: Lockdown*) and **Glass Cannon
Unplugged / 11 bit studios** (*Frostpunk: The Board Game*), and are explicitly
excluded from the GPL v3.0 license.
