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

[What is it?](#what-is-it) · [Add-ons &amp; SDK](#add-ons--sdk) · [Board Games](#board-games) · [Quick start](#quick-start) · [Documentation](#documentation) · [Training data](docs/BOARD-VISION.md)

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
Browse, favorite, install, and update games directly inside the built-in
**Add-on Library** (**Settings → Add-ons**):

<div align="center">
  <img src="readme-assets/addon-library.gif" width="760" alt="TableTop Beamer Add-on Library showing official add-on tiles, the Detail View with AI and board highlights, and the Add Custom GitHub or local Git folder tab" />
  <br />
  <sub><em>Built-in Add-on Library: browse tiles, inspect details and AI requirements, or add custom GitHub / local Git repositories.</em></sub>
</div>

### Official Add-ons

Click any card to open its repository with full feature overview, GIF demos, and setup details:

<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <a href="https://github.com/McFredward/tt-beamer-addon-wargame">
        <img src="readme-assets/addon-tile-wargame.jpg" width="260" alt="Wargame / RPG Add-on for TableTop Beamer" />
      </a>
      <br />
      <a href="https://github.com/McFredward/tt-beamer-addon-wargame"><strong>Wargame / RPG</strong></a>
      <br />
      <sub><code>SDK Add-on</code> · <code>Local GPU AI</code></sub>
      <br /><br />
      <sub>Battlemaps, Fog of War, WebGL2 FX brushes, physical-scale rulers &amp; templates, 3D terrain cutouts, online map discovery, and optional local GPU AI generator &amp; animator.</sub>
      <br /><br />
      <a href="https://github.com/McFredward/tt-beamer-addon-wargame"><strong>Features &amp; setup →</strong></a>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="https://github.com/McFredward/tt-beamer-addon-nemesis">
        <img src="readme-assets/addon-tile-nemesis.jpg" width="260" alt="Nemesis &amp; Nemesis Lockdown Add-on for TableTop Beamer" />
      </a>
      <br />
      <a href="https://github.com/McFredward/tt-beamer-addon-nemesis"><strong>Nemesis &amp; Nemesis Lockdown</strong></a>
      <br />
      <sub><code>SDK Add-on</code> · <code>Camera AI</code></sub>
      <br /><br />
      <sub>All 4 official boards (Nemesis A/B &amp; Lockdown A/B), animations, dynamic ship ambience, local camera piece recognition, auto-calibration, and optional AI Intruder Player.</sub>
      <br /><br />
      <a href="https://github.com/McFredward/tt-beamer-addon-nemesis"><strong>Features &amp; setup →</strong></a>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="https://github.com/McFredward/tt-beamer-addon-frostpunk">
        <img src="readme-assets/addon-tile-frostpunk.jpg" width="260" alt="Frostpunk Add-on for TableTop Beamer" />
      </a>
      <br />
      <a href="https://github.com/McFredward/tt-beamer-addon-frostpunk"><strong>Frostpunk</strong></a>
      <br />
      <sub><code>Board Package</code> · <code>Zero Code</code></sub>
      <br /><br />
      <sub>Frostpunk: The Board Game with mapped hex zones, central Generator heat &amp; boost effects, snowstorm overlays, and sound effects. Hot-installs with no restart.</sub>
      <br /><br />
      <a href="https://github.com/McFredward/tt-beamer-addon-frostpunk"><strong>Features &amp; setup →</strong></a>
    </td>
  </tr>
</table>

### Building your own add-on

You can add any custom GitHub repository or local Git folder directly from the
**Add Custom** tab in the Add-on Library. TableTop Beamer tracks `main`-branch
version bumps automatically and supports two formats (see
[**docs/addon-sdk.md**](docs/addon-sdk.md)):

- **Board Package (zero code):** For standard board games with board artwork,
  rooms, play areas, animations, and audio. Export your board via **Settings →
  Board → Export Board (`.zip`)** and host the extracted files on GitHub.
  Installs and updates live without restarting the server.
- **Add-on SDK (`index.mjs`):** For games that need custom dashboard controls,
  custom `/ssr` projector overlays, custom game engines, or local camera / AI
  models (with weights hosted on your repository's GitHub Releases).

---

## Board Games

Beyond installable add-ons, TableTop Beamer works out of the box with any
physical board game you want to set up yourself:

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
  volume, configurable ambient background audio, and draggable or camera-tracked
  board objects.
- **Board export &amp; import.** Export an entire board (artwork, rooms,
  animations, and sounds) into a single `.zip` file to back up, share, or host
  directly as a zero-code Board Package add-on on GitHub.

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
  [**Wargame / RPG**](https://github.com/McFredward/tt-beamer-addon-wargame),
  [**Nemesis &amp; Nemesis Lockdown**](https://github.com/McFredward/tt-beamer-addon-nemesis),
  [**Frostpunk**](https://github.com/McFredward/tt-beamer-addon-frostpunk), or a
  community add-on (or create your own custom board under **Settings → Board**).
- **For Tabletop RPGs &amp; Wargames:** Select **Wargame / RPG**, run
  **Projection → Calibrate** with your table dimensions, and open the
  **Battlemap Library** to pick or discover a map
  ([Wargame / RPG guide](https://github.com/McFredward/tt-beamer-addon-wargame)).
- **For Nemesis camera features:** Clear the board, run **Projection → Auto
  calibrate**, and turn on **Camera effects**
  ([Nemesis &amp; Lockdown guide](https://github.com/McFredward/tt-beamer-addon-nemesis)).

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
