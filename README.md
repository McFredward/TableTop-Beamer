<div align="center">

<img src="readme-assets/tt-beamer-logo.svg" width="72" height="72" alt="TableTop Beamer logo" />

# TableTop Beamer

**Projection mapping for tabletop board games.**

Run the dashboard on a phone, tablet, or PC. Trigger effects by tapping rooms, or let a board camera drive them automatically in Nemesis.

[Quick start](#quick-start) · [Board camera](#board-camera) · [Training and contributions](docs/BOARD-VISION.md)

</div>

![TableTop Beamer dashboard with Nemesis Board B and its room effects](readme-assets/dashboard-play.jpg)

## Board camera

The Raspberry Pi sends the camera feed to the TT-Beamer PC for local processing.

- **Auto calibrate.** A USB camera on the Raspberry Pi watches projected patterns. TT-Beamer aligns the projection to the physical board and applies the saved calibration profile.
- **Camera effects.** On Nemesis A and B, local detection tracks native pieces, markers, and the round and self-destruct counters. Physical changes can start and stop room effects or cue events such as the hyperspace jump. Configure the bindings in the animation editor.
- **Game observations.** Inspect the live image, labeled detections and counters, and the effects inferred from them. Zoom in or filter the bounding boxes by class. Open the dashboard via `localhost` on the TT-Beamer PC to view the feed.

![Game observations showing labeled pieces, round counters, and inferred effects on a recorded Nemesis camera frame](readme-assets/camera-observations.jpg)

## What you can play

Nemesis, Nemesis Lockdown, and Frostpunk ship with board layouts and starter effects. Map your own boards, group rooms, and use coded effects or your own GIF, MP4, and audio files. Export a board with its effects and calibration as a `.zip`.

<p align="center">
  <img src="readme-assets/example_board.gif" width="300" alt="Projected effects on Nemesis" />
  <img src="readme-assets/example_board_frostpunk.gif" width="300" alt="Projected snow and lights on Frostpunk" />
</p>

## Quick start

1. Run TT-Beamer on a Windows x64 or 64-bit Linux PC on your local network. The camera features described here are on `development`.

   ```bash
   git clone --branch development https://github.com/McFredward/TableTop-Beamer.git
   cd TableTop-Beamer
   ./start.sh
   ```

   On Windows, double-click `start.bat` instead of running `./start.sh`.
2. Open `/` on your controller and `/output/` in fullscreen on the computer connected to the projector. The launcher prints both addresses.
3. For camera setup, connect the USB camera to the Pi and open **Projection → Pi output** on the server PC. Pair a Pi with SSH enabled or follow **Manual setup** in the dialog. Clear the board, then choose **Projection → Auto calibrate**. Turn on **Camera effects** to let detections trigger animations.

[Installation and troubleshooting](docs/INSTALL.md) · [Dashboard, mapping, and animation editor](docs/USAGE.md) · [Utilities](docs/UTILITIES.md)

## Contribute

Train an EdgeCrafter detector locally or submit new labeled scenes as a pull request. [Training and contribution guide](docs/BOARD-VISION.md) · [Nemesis camera dataset on Hugging Face](https://huggingface.co/datasets/McFredward/tt-beamer-nemesis-board-vision)

[Report an issue](https://github.com/McFredward/TableTop-Beamer/issues) · [GNU GPL v3](LICENCE)
