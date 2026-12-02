<div align="center">

<img src="readme-assets/tt-beamer-logo.svg" width="72" height="72" alt="TableTop Beamer logo" />

# TableTop Beamer

**Atmospheric projection mapping for tabletop board games.**

Project alarms, fire, scanners, and scenery onto a physical board. Tap rooms from a phone, tablet, or PC, or let a board camera drive effects in Nemesis.

[Board camera](#board-camera) · [Highlights](#highlights) · [Quick start](#quick-start) · [Training and contributions](docs/BOARD-VISION.md)

</div>

![TableTop Beamer dashboard with Nemesis Board B and its room effects](readme-assets/dashboard-play.jpg)

## Board camera

A USB camera on the Raspberry Pi sends images to the TT-Beamer PC for local processing.

- **Auto calibrate.** The camera watches a series of projected patterns. TT-Beamer aligns the projection to the physical board, saves the result as `autocalibrated`, and activates the profile.
- **Camera effects on Nemesis A and B.** Recognize native markers, miniatures, and the round and self-destruct counters. Fire and malfunction effects can follow the physical markers, and a confirmed round change can cue the hyperspace jump. The animation editor lets you choose which detections trigger each effect.
- **Game observations.** On the TT-Beamer PC, open the dashboard via `localhost` to switch between the live image and labeled detections. Zoom in, filter the bounding boxes by class, and inspect the counters and inferred effects.

![Game observations replay showing miniatures and tokens on a real Nemesis table and the round counter at 9, 1, and 0](readme-assets/camera-recognition.gif)

*Three recorded sequences from a real Nemesis table, with the detector’s boxes for aliens, fire, and malfunction markers under active projection. The sidebar shows the round and self-destruct values read from the camera.*

## Highlights

- **Ready-to-play boards.** Both sides of **Nemesis** and **Nemesis Lockdown**, plus **Frostpunk**, ship with drawn room polygons and a starter animation library.
- **Shared dashboard and projector view.** Tap rooms or cluster pads in the mobile-friendly dashboard at `/`. The fullscreen `/output/` view shows the mapped effects on the physical board. Multiple controllers share the same running effects through the server.
- **Manual projection mapping.** Drag, rotate, and scale a WebGL mesh to match the board. Add horizontal and vertical lines for finer adjustments. Corner handles stay reachable when zoomed in. Save and switch alignment profiles per board.
- **Custom boards and clusters.** Import a board image, draw room and play-area polygons, and group rooms into a single trigger. Export a `.zip` with the board image, geometry, animations, sounds, and calibration.
- **Animation library.** Edit and reorder effects for **Room**, **Inside**, and **Outside**. Use built-in coded effects or upload GIFs, MP4s, and audio. Coded effects include snowstorms with adjustable density and flake size, city workers with lanterns, heat, parallax space, solid colors, hull flicker, scanners, and alarms.
- **Playback and live editing.** GIFs and MP4s can loop, play once, freeze at the end, or boomerang. Set an initial direction or re-trigger a configured freeze effect to reverse it mid-play. Set fades, opacity, speed, and sound per animation. Edit running effects from **Active animations** and save the adjustments as defaults.
- **Sound.** Attach a sound to an animation, configure its loop and volume, and set a master volume. Nemesis has German and English announcements and configurable ship ambience.
- **Server-side rendering.** The TT-Beamer PC renders and streams the projection. A Raspberry Pi can receive the fullscreen stream.

<details>
<summary>Projected examples from Nemesis and Frostpunk</summary>
<p align="center">
  <img src="readme-assets/example_board.gif" width="300" alt="Projected effects on Nemesis" />
  <img src="readme-assets/example_board_frostpunk.gif" width="300" alt="Projected snow and lights on Frostpunk" />
</p>
</details>

<details>
<summary>Projector view, manual alignment, room editing, and the animation editor</summary>
<p align="center">
  <img src="readme-assets/output_mode.gif" width="380" alt="Fullscreen projector output" />
  <img src="readme-assets/align_mode.gif" width="380" alt="Adjusting the manual projection mesh" />
  <img src="readme-assets/edit_polygons.gif" width="380" alt="Drawing and editing room polygons" />
  <img src="readme-assets/edit_animations.gif" width="380" alt="Editing the board animation library" />
</p>
</details>

## Requirements

| Component | Setup |
|---|---|
| Projector | A short-throw projector mounted above the table |
| Server | Windows x64 or 64-bit Linux PC on the local network. The launcher prepares Node.js and the application dependencies. |
| Projector client | Raspberry Pi 4/5 or a mini PC with a modern browser |
| Controller | Phone, tablet, or PC with a modern browser |
| Board camera | Optional USB camera connected to the Raspberry Pi |

The reference setup uses a BenQ TH671ST short-throw projector and a Raspberry Pi 5 (8 GB).

## Quick start

1. Clone the `development` branch for the camera features described here. Start the server with `./start.sh` on Linux or double-click `start.bat` on Windows.

   ```bash
   git clone --branch development https://github.com/McFredward/TableTop-Beamer.git
   cd TableTop-Beamer
   ./start.sh
   ```

2. Use the LAN addresses printed by the launcher. Open `/` on your controller and `/output/` fullscreen on the device connected to the projector.
3. For camera setup, connect the USB camera to the Pi. From the server PC, open **Projection → Pi output** and pair a Pi with SSH enabled, or use **Manual setup command** in the dialog. Clear the board, choose **Projection → Auto calibrate**, then turn on **Camera effects**.

### Stream tuning

- Keep `/output/` in the foreground on the projector client. The Pi output launcher opens Chromium in fullscreen kiosk mode.
- Use **Settings → System → Server Side Rendering** to choose H.264 or VP9, bitrate, and content hint. **Board-specific** uses the codec saved for each board. H.264 is a good starting point on a CPU-only server.
- **Adaptive video quality** is on by default. It can switch MP4 effects to 480p proxies during sustained frame drops and restore the original quality when load falls. Both changes preserve the playback position.

## Documentation and contributions

| Guide | Covers |
|---|---|
| [Installation](docs/INSTALL.md) | Launcher, manual setup, and troubleshooting |
| [Usage](docs/USAGE.md) | Dashboard, alignment profiles, animation editor, and board export |
| [Utilities](docs/UTILITIES.md) | Projector cropping and seamless video looping |
| [Architecture](docs/ARCHITECTURE.md) | Rendering, synchronization, and project structure |
| [Board vision](docs/BOARD-VISION.md) | Optional EdgeCrafter fine-tuning and how to submit labeled camera scenes as a pull request |

[Nemesis camera dataset on Hugging Face](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision) · [Report an issue](https://github.com/McFredward/TableTop-Beamer/issues) · [GNU GPL v3](LICENCE)
