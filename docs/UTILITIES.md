# Helper Scripts & Advanced Setup

Optional helper scripts, manual Raspberry Pi / camera configuration, vision
overrides, cache maintenance, and diagnostic tools. You do not need any of these
for normal day-to-day use — the main app handles standard setup automatically.

## Contents

- [Helper scripts](#helper-scripts)
  - [`loop_video.sh` — make non-looping videos loop smoothly](#loop_videosh--make-non-looping-videos-loop-smoothly)
  - [`projection_mapper.py` — crop projector output with `xrandr`](#projection_mapperpy--crop-projector-output-with-xrandr)
- [Board camera](#board-camera)
  - [Standard setup via Pi output (Chromium)](#standard-setup-via-pi-output-chromium)
  - [Manual Chromium launch & fixed camera IP](#manual-chromium-launch--fixed-camera-ip)
  - [How automatic board alignment works](#how-automatic-board-alignment-works)
  - [Alternative camera capture with µStreamer](#alternative-camera-capture-with-µstreamer)
- [Nemesis camera detector & overrides](#nemesis-camera-detector--overrides)
  - [Automatic installation & GPU acceleration](#automatic-installation--gpu-acceleration)
  - [Environment variables & `.vision/settings.json`](#environment-variables--visionsettingsjson)
  - [How detections trigger and stop effects](#how-detections-trigger-and-stop-effects)
- [Media cache maintenance](#media-cache-maintenance)
- [Advanced: custom vision models & offline scripts](#advanced-custom-vision-models--offline-scripts)
- [Advanced diagnostics](#advanced-diagnostics)

---

## Helper scripts

### `loop_video.sh` — make non-looping videos loop smoothly

If you have an MP4 animation that jumps visibly when it restarts,
`scripts/loop_video.sh` uses `ffmpeg` to cross-fade the end into the beginning
so it loops cleanly. Upload the output file in **Settings → Animations**.

Requires `ffmpeg` (already installed after running `./start.sh` on Linux, or use
the portable `ffmpeg` downloaded by `start.bat` on Windows):

```bash
# Writes <input>_looped.mp4 next to the input file
./scripts/loop_video.sh my_clip.mp4

# Custom output path
./scripts/loop_video.sh my_clip.mp4 my_clip_seamless.mp4

# Custom cross-fade length in seconds (default: automatic, ~1 s)
./scripts/loop_video.sh my_clip.mp4 my_clip_seamless.mp4 2
```

Audio (if present) is cross-faded along with the video.

### `projection_mapper.py` — crop projector output with `xrandr`

The in-browser **Manual align** grid is enough for most tables. If you also want
to crop the entire Raspberry Pi display signal to your table before opening the
browser, `scripts/projection_mapper.py` sets an `xrandr` display transform.

> Only works on Raspberry Pi OS using the X11 desktop session (not Wayland).

**Switch the Pi to X11 (if needed):**

```bash
sudo cp /etc/lightdm/lightdm.conf /etc/lightdm/lightdm.conf.bak
sudo sed -i 's/user-session=.*/user-session=rpd-x/' /etc/lightdm/lightdm.conf
sudo sed -i 's/autologin-session=.*/autologin-session=rpd-x/' /etc/lightdm/lightdm.conf
sudo systemctl restart lightdm
```

**Install and run on the Pi:**

```bash
sudo apt update
sudo apt install -y python3 python3-venv

cd ~ && git clone https://github.com/McFredward/TableTop-Beamer
cd TableTop-Beamer/scripts

python3 -m venv venv
./venv/bin/pip install pygame numpy

~/TableTop-Beamer/scripts/venv/bin/python projection_mapper.py
```

Drag the corners with the mouse, fine-tune with arrow keys, press **Enter** to
apply, or **Esc** to exit.

*(Looking for movable board pieces like the Lockdown Elevator? See
[USAGE.md — Movable projection objects](USAGE.md#movable-projection-objects).)*

---

## Board camera

### Standard setup via Pi output (Chromium)

1. Start TT-Beamer on your server PC, plug the USB camera into the Raspberry Pi,
   and connect both devices to the same local network.
2. On the server PC dashboard, open **Projection → Pi output**. TT-Beamer scans
   the local network and lists discovered Raspberry Pi devices. Select yours
   (SSH must be enabled on the Pi, and the Pi desktop must be signed in).
3. Verify the username, confirm the Pi's SSH fingerprint on first connect, enter
   the password, and click **Start fullscreen**. TT-Beamer enables HDMI output,
   pairs the camera, and opens `/output/` fullscreen in a dedicated Chromium
   profile. Check **Camera → Live camera** on the PC to confirm the image.

After the first connection, TT-Beamer saves a restricted SSH key so future
starts do not ask for your password — even if the Pi's IP changes. The **Pi
output** dialog also includes **Refresh browser** and **Restart Pi**.

If your Pi does not have SSH enabled, click **Manual setup command** in the same
dialog and paste the command into a terminal on the Pi desktop within five
minutes. Allow camera access in Chromium when prompted. This also creates a
**TT-Beamer Output** launcher in the Pi's application menu.

### Manual Chromium launch & fixed camera IP

A fresh install accepts camera uploads only from a paired Pi (or an explicitly
configured IP). To authorize a fixed Pi IP without pairing, set
`TT_BEAMER_OUTPUT_CAMERA_IP` before starting the server.

To launch Chromium manually on a trusted local network over HTTP (replace
`<server-ip>:4173` with your PC's local address):

```bash
chromium --disable-features=WebRtcPipeWireCamera \
  --unsafely-treat-insecure-origin-as-secure=http://<server-ip>:4173 \
  http://<server-ip>:4173/output/
```

- `--disable-features=WebRtcPipeWireCamera` uses direct V4L2 camera capture on
  Raspberry Pi OS.
- Grant camera permission once in the graphical desktop session; you can add
  `--kiosk` afterwards. Stop any existing Chromium window before changing flags.
- Keep only one `/output/` tab open on the Pi (closing it releases the camera).
  Capture requests up to 3840×2160 and sends JPEGs at up to 2 fps (~6 Mbit/s) so
  live projection bandwidth stays clear.
- Check `http://127.0.0.1:4173/api/camera/status` on the server PC to verify
  that status is `streaming` and check resolution/FPS. The latest raw JPEG is
  available locally at `http://127.0.0.1:4173/api/camera/latest.jpg`. If you put
  TT-Beamer behind a reverse proxy, block `/api/camera/latest.jpg` and
  `/api/camera/vision.jpg` externally.

### How automatic board alignment works

Lay the matching board flat with all four corners visible to the camera, keep
`/output/` in the foreground, and run **Projection → Auto calibrate**.

The projector displays a dark reference frame followed by coded white dots,
matches the printed board to its reference artwork, refines grids up to 13×13
(and adds local refinement lines up to 16 per axis where needed), verifies room
outlines and indicators, and activates the result as the board's
**autocalibrated** profile. Items beside the board can stay on the table. If you
later tweak that grid manually, **Save** prompts for a new profile name so the
automatic result stays separate.

### Alternative camera capture with µStreamer

Instead of browser capture, you can run `ustreamer` on the Pi and point the PC
server directly at its MJPEG stream.

**On the Raspberry Pi:**

```bash
sudo apt install ustreamer v4l-utils
v4l2-ctl --list-devices
v4l2-ctl --device=/dev/video0 --list-formats-ext
```

Start µStreamer using your camera's 3840×2160 MJPEG mode (replace the device and
Pi IP as needed; prefer `/dev/v4l/by-id/...` for a persistent device path):

```bash
ustreamer --device=/dev/video0 --format=MJPEG --encoder=HW \
  --resolution=3840x2160 --desired-fps=30 \
  --host=<pi-ip> --port=8092
```

`--encoder=HW` forwards the camera's hardware JPEGs directly. Reserve the Pi's
IP in your router and run µStreamer as a systemd service once tested. See the
[µStreamer manual](https://github.com/pikvm/ustreamer/blob/master/man/ustreamer.1).

**On the server PC:**

Pass the stream URL when starting TT-Beamer (`TT_BEAMER_OUTPUT_CAMERA_IP` takes
precedence if both are set):

```powershell
# Windows PowerShell
$env:TT_BEAMER_CAMERA_URL = "http://<pi-ip>:8092/stream"
.\start.bat
```

```bash
# Linux
TT_BEAMER_CAMERA_URL=http://<pi-ip>:8092/stream ./start.sh
```

Verify via `http://127.0.0.1:4173/api/camera/status`.

---

## Nemesis camera detector & overrides

### Automatic installation & GPU acceleration

`start.sh` and `start.bat` automatically download the published 24-class
EdgeCrafter ONNX model (`nemesis`), verify its SHA-256 checksum, and set up its
local Python runtime inside `.vision/` on first run. On updates, a new model is
fetched automatically if its checksum changes.

- **Supported boards:** Classic Nemesis (A & B) and Nemesis: Lockdown (A & B).
- **Automatic hardware selection:**
  - **Linux x86-64:** NVIDIA CUDA → AMD ROCm/MIGraphX → CPU. (AMD acceleration
    requires a [ROCm-supported GPU](https://rocm.docs.amd.com/projects/ai-ecosystem/en/latest/inference/onnxruntime.html)
    and access to `/dev/kfd` and the GPU render device; first run compiles
    kernels once.)
  - **Windows x86-64:** NVIDIA CUDA → DirectML → CPU.
- **On-demand loading:** The detector loads only while **Camera effects** is on
  or **Camera → Game observations** is open, and unloads automatically when
  neither is active. **Live camera** works without loading the model.
- **Model release & license:** Downloaded from the release configured in
  `config/camera-models.json` (currently
  [nemesis-edgecrafter-v4.1](https://github.com/McFredward/TableTop-Beamer/releases/tag/nemesis-edgecrafter-v4.1)).
  EdgeCrafter is distributed under its
  [noncommercial license](https://github.com/Intellindust-AI-Lab/EdgeCrafter/blob/main/LICENSE.md)
  — keep the bundled license and attribution files inside `.vision/`.

### Environment variables & `.vision/settings.json`

To override the automatic detector setup, set environment variables before
starting the launcher, or save persistent defaults in `.vision/settings.json`
(environment variables take priority):

| Environment variable | `.vision/settings.json` key | Purpose |
|---|---|---|
| `TT_BEAMER_VISION_AUTOSTART=0` | — | Disable automatic model download and managed worker startup |
| `TT_BEAMER_VISION_DEVICE` | `device` | Force backend: `auto`, `cuda`, `migraphx`, or `cpu` |
| `TT_BEAMER_VISION_PYTHON` | `python` | Path to a custom Python interpreter with inference packages installed |
| `TT_BEAMER_VISION_CHECKPOINT` | `checkpoint` | Path to a custom `.onnx` or `.pth` model checkpoint |
| `TT_BEAMER_VISION_MODEL_ID` | `modelId` | Override the model ID (default: `nemesis`) |
| `TT_BEAMER_VISION_ROI` | `roi` | Restrict analysis to a crop `x,y,width,height` in source camera pixels |
| `TT_BEAMER_VISION_TILE_SIZE` | `tileSize` | Tile size in pixels (default `800` for EdgeCrafter) |

Example override on Windows PowerShell:

```powershell
$env:TT_BEAMER_VISION_DEVICE = "cpu"
.\start.bat
```

### How detections trigger and stop effects

- Open **Camera → Game observations** on the server PC to inspect bounding boxes,
  filter classes, zoom/pan, and view track readings.
- **Stability rules:** Strong, unambiguous detections start linked animations on
  the first clear frame (Fire also performs a local image check to reject dice
  and reflections). Stopping an effect normally waits for two clear readings of
  the previous position, while glare, hands, or occlusions hold the last known
  state. Room animations can also set a **Verification opacity** so the renderer
  briefly dims an uncertain room while the camera double-checks it.
- **Classic Nemesis built-in track rules:** Round positions 8–1 loop **Scanning**
  in the Hibernatorium/Cryochamber; Self-Destruct positions 3 and below loop
  **Intruder Alert** across the ship interior.
- **Custom bindings:** Under **Settings → Animations → Camera automation**, pick
  any registered model and class, set minimum confidence, and click **Apply**.
  **Waiting for model** in the dashboard simply means the worker is still
  loading or waiting for its first frame.

---

## Media cache maintenance

TT-Beamer caches converted MP4 variants on demand under `resources/`:

- `resources/.reverse-cache/` — reversed MP4 copies (created automatically via
  `GET /api/animation-reverse?asset=<path>[&height=360|480|720]`).
- `resources/.proxy-cache/` — downscaled 480p MP4 copies without audio for
  adaptive video quality (created via
  `GET /api/animation-proxy?asset=<path>&height=360|480|720`).

Both folders are safe to delete at any time while the server is stopped; files
are regenerated automatically when needed:

```bash
rm -rf resources/.reverse-cache resources/.proxy-cache
```

---

## Advanced: custom vision models & offline scripts

These scripts under `scripts/` are **not needed for normal play** — they are
for contributors and advanced users testing custom detectors or preparing
training datasets:

- **`scripts/prepare_board_dataset.py`** — validates a COCO annotation file
  (`scene_group` and `lighting` fields), checks for duplicate images across
  splits, and exports train/valid/test folders (optional `--grayscale-miniatures`
  adds grayscale copies for miniature paint-scheme invariance):
  ```bash
  python scripts/prepare_board_dataset.py captures/board.coco.json \
    --output captures/dataset --valid-scene placement-04 --test-scene placement-06
  ```
- **`scripts/benchmark_board_vision.py`** — offline latency and VRAM benchmark
  on a saved camera JPEG (`--device cuda`, `--roi x,y,w,h`, `--tile-size 960`,
  `--checkpoint path/to/weights`).
- **`scripts/stream_board_vision.py`** — standalone vision worker for testing an
  external checkpoint manually (`--device cuda`, `--game`, `--checkpoint ...`,
  `--model-id my-detector`, `--max-fps 1`, `--roi ...`, `--tile-size 960`).

For training datasets and EdgeCrafter fine-tuning steps, see
[BOARD-VISION.md](BOARD-VISION.md).

---

## Advanced diagnostics

Intended for troubleshooting and bug reports, not normal play.

### One-click diagnostic log bundle (bug reports)

Open **Settings → System → Diagnostics** and click **Download Diagnostic Logs
(.zip)** (or fetch `GET /api/diagnostics/bundle` directly). The archive contains:

- `system-summary.json` — TT-Beamer version, OS, Node.js version, memory,
  active board, camera/Pi status, and Piece Recognition model status.
- `server-console-buffer.log` — recent in-memory server console output.
- `start.log` / `start.log.err` — current session launcher logs.
- `start.previous.log` / `start.previous.log.err` — preserved logs from the
  previous session (useful after a crash and restart).
- `client-browser-errors.jsonl` — uncaught browser errors, promise rejections,
  and key playback/sync warnings automatically forwarded from `/` and `/output`.
- `live-sync.tail.jsonl` — recent tail of `logs/live-sync.jsonl`.
- `vision-settings.json` — sanitized `.vision/settings.json` (if present).

API keys, HuggingFace/GitHub tokens, Bearer headers, passwords, and local OS
usernames are redacted automatically before creating the archive.

### Server diagnostic endpoints

- **`GET /api/diag/ssr-screenshot`** — returns a JPEG of what the server's
  hidden render tab is currently drawing (`503` if not ready yet).
- **`GET /api/diag/ssr-eval-in-tab?expr=…`** — runs a short read-only JS
  expression inside the hidden render tab (localhost-only unless started with
  `SSR_DIAG_ENABLE=1`; capped at 2048 chars without newlines or nested `eval`).

### Browser console flags & `[58]` playback logs

Set either flag in browser DevTools (`F12` → Console) for the current session:

- `window.TT_MP4_DIAG = true` (or add `?mp4diag=1` to the URL) — prints a
  1-second summary of MP4 paint states (`live`, `stale`, `fallback`, `gated-out`,
  `no-frame`).
- `window.TT_DEBUG_58 = true` — enables verbose animation playback diagnostics.

Permanent event-only `[58]` `console.warn` lines are always active in DevTools
and can be filtered by `[58]` when filing a playback bug report:

| Tag | Meaning |
|---|---|
| `[58] re-trigger` / `[58] quick-toggle` | Tap routed to direction flip vs. stop on an occupied room |
| `[58] cluster-toggle` / `[58] cluster-retrigger` | Cluster pad toggle or per-room direction flip |
| `[58] phase` / `[58] src-swap` | Forward / reverse / frozen phase transitions and video URL swaps |
| `[58] quality` / `[58] quality-swap` | Adaptive 480p tier switches |
| `[58] anim-removed` / `[58] anim-absent-*` | Animation removal reasons and transient sync grace periods |
| `[58] prune-release` / `[58] release-video` | Video element pool release events |
| `[58] boomerang-degraded` | Boomerang could not resolve a reverse video copy |
| `[58] select` / `[58] re-stamp-accepted` | Room audio selection and live-sync re-stamp events |
