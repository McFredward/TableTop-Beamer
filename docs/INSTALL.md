# Installation

This guide is for anyone who just wants to run TableTop Beamer for game night
without setting up Node.js or developer tools manually.

**Quick summary:**
- **Linux:** Open a terminal in the project folder and run `./start.sh`.
- **Windows:** Double-click `start.bat` in File Explorer.

The first start takes about 2–5 minutes while it downloads everything it needs.
After that, starting TT-Beamer takes under 30 seconds.

## Contents

- [What the start scripts do](#what-the-start-scripts-do)
- [Linux (Debian / Ubuntu / Mint / Pop!_OS)](#linux-debian--ubuntu--mint--pop_os)
- [Windows 10 / 11](#windows-10--11)
- [Optional features (updates, camera, AI)](#optional-features-updates-camera-ai)
- [Troubleshooting](#troubleshooting)
- [Advanced: run without the launcher](#advanced-run-without-the-launcher)

---

## What the start scripts do

When you run `start.sh` or `start.bat`, the launcher handles setup automatically:

1. **Downloads a local copy of Node.js 22** into `.node-portable/` inside the
   project folder. Nothing is installed globally on your system.
2. **Checks required system tools** (Chrome or Edge, `ffmpeg`, and on Linux
   `xvfb` to render the projector stream off-screen):
   - On **Debian/Ubuntu Linux**, missing packages are installed via
     `sudo apt install` (asks once for your password).
   - On **Windows**, Microsoft Edge (built into Windows) or Google Chrome is
     used, and `ffmpeg` is downloaded as a portable copy into
     `ffmpeg-portable/` (no admin rights needed).
3. **Installs project packages** (`npm ci`), including the built-in video
   streaming component that sends the projection to your Raspberry Pi. On Linux,
   the first run can take a little longer if that component has to be compiled.
4. **Prepares the Nemesis piece-recognition model** (if camera vision is
   enabled, default on).
5. **Starts the server and opens the dashboard** at `http://localhost:4173/`.
   The console also prints your local network addresses (for example
   `http://192.168.x.x:4173/`) to open on your phone/tablet and `/output/` on
   your Raspberry Pi.

Press **Ctrl+C** in the terminal/console window (or close the window on Windows)
to stop TT-Beamer cleanly — all background processes shut down within a few
seconds.

---

## Linux (Debian / Ubuntu / Mint / Pop!_OS)

### Prerequisites

- 64-bit Linux PC (Intel/AMD `x86_64` or `ARM64`).
- `bash`, `curl`, and `tar` (preinstalled on modern Linux).
- A user account with `sudo` rights to install missing system packages once.

### First run

1. [Download the latest release](https://github.com/McFredward/TableTop-Beamer/releases/latest)
   (and unzip it) or clone the repository.
2. Open a terminal in the project folder and run:
   ```bash
   ./start.sh
   ```
3. Enter your password once if prompted to install missing packages
   (`xvfb`, `chromium-browser`, `ffmpeg`, `build-essential`, `python3`).
4. Wait ~2–5 minutes while setup completes. Your browser opens the dashboard
   automatically.

### Later runs

```bash
./start.sh
```

No password prompt and no downloads — the dashboard opens in under 30 seconds.

### Other Linux distributions (Fedora / Arch / openSUSE)

The script cannot auto-install packages on non-`apt` distros, but it prints the
exact install command for your distro and exits. Run that command once, then run
`./start.sh` again.

---

## Windows 10 / 11

### Prerequisites

- A standard 64-bit Windows PC (Intel or AMD). **Windows on ARM** (such as
  Snapdragon laptops) is **not supported**, because the video-streaming
  component used to send the projection to the Raspberry Pi has no ARM64 Windows
  build.
- Microsoft Edge (included with Windows) or Google Chrome.

### First run

1. [Download the latest release](https://github.com/McFredward/TableTop-Beamer/releases/latest)
   and extract it to a folder on your PC.
2. Open the folder in **File Explorer** and double-click `start.bat`.
3. Wait ~2–5 minutes while the console window downloads:
   - Node.js 22 (~30 MB)
   - Portable `ffmpeg` (~92 MB)
   - Project packages and video streaming component (~150 MB)
   - Nemesis camera recognition model (if enabled)
4. Your default browser opens the dashboard automatically.

### Later runs

Double-click `start.bat` again. Existing downloads are reused and the dashboard
opens in under 30 seconds.

### What to expect on Windows

- You will see the console window with your local network URLs, and your browser
  opens the dashboard.
- You will **not** see a second Chrome/Edge window pop up: the projector video
  stream renders silently in the background (headless mode).
- Closing the console window or pressing **Ctrl+C** cleanly stops all background
  processes (`node.exe`, browser, and streaming worker) within a few seconds.

### "Windows protected your PC" (SmartScreen popup)

Windows SmartScreen may warn that `start.bat` is unrecognized because it is an
unsigned script. Click **More info** → **Run anyway**.

To avoid this warning in the future, right-click `start.bat` → **Properties** →
check **Unblock** → **OK**.

---

## Optional features (updates, camera, AI)

### Automatic release updates

On startup, TT-Beamer checks GitHub for a newer stable release. If one is
available, open the dashboard on the server PC and pick **Update and restart**
or **Later**. Your boards, edits, and uploaded media are kept. Offline startups
work normally without internet access.

Automatic updates work for extracted release folders and Git checkouts that can
fast-forward cleanly.

### Board camera for Nemesis & Nemesis: Lockdown

The launcher automatically downloads and verifies the Nemesis recognition model
on the first run (allow a little extra time for that download).

To connect your Raspberry Pi and camera:

1. Plug the projector and USB camera into the Raspberry Pi, and start TT-Beamer
   on your PC.
2. Open **Projection → Pi output** on the PC dashboard.
3. Select and pair your Pi over SSH, or copy the **Manual setup command** into a
   terminal on the Pi desktop.
4. Clear the board, run **Projection → Auto calibrate**, then switch on
   **Camera effects**. Use **Camera** on the dashboard to check the live view.

For manual camera flags or using µStreamer, see
[UTILITIES.md — Board camera](UTILITIES.md#board-camera).

### AI Intruder Player (Nemesis & Lockdown only)

The AI Intruder Player is optional and off by default (and can be hidden
completely under **Settings → AI**). You do not need to install any AI tools or
voice engines yourself: once a board camera is connected, open **Settings → AI**
and follow the built-in 3-step setup wizard. See
[USAGE.md — AI Intruder Player](USAGE.md#ai-intruder-player-nemesis-only-optional).

---

## Troubleshooting

### Linux: "permission denied" when running `./start.sh`

Restore the executable permission and try again:

```bash
chmod +x start.sh
./start.sh
```

### Linux: `sudo apt install` fails with "Unable to locate package"

Refresh your package list first, then run `./start.sh` again:

```bash
sudo apt update
```

### Linux: "No free X display in :99..:108"

An old off-screen display (`Xvfb`) is still running. Either reboot, or stop it:

```bash
pgrep Xvfb | xargs -r kill
```

### Windows: "no Chrome or Edge browser found"

Install Microsoft Edge (Microsoft Store) or Google Chrome
(https://www.google.com/chrome/), then run `start.bat` again.

### Windows: `npm ci` fails with "mediasoup-worker prebuilt fetch failed"

Your network or firewall is likely blocking the download of the video-streaming
component. Workaround:

1. On an unrestricted network (for example via mobile hotspot), download the
   matching `mediasoup-worker-*-win-x64.tgz` file from
   https://github.com/versatica/mediasoup/releases.
2. Extract `mediasoup-worker.exe` to a folder on your PC.
3. Point TT-Beamer to that file and run `start.bat`:
   ```cmd
   set MEDIASOUP_WORKER_BIN=C:\path\to\mediasoup-worker.exe
   start.bat
   ```

### Port 4173 is already in use

Start TT-Beamer on a different port:

**Linux:**
```bash
PORT=9000 ./start.sh
```

**Windows (Command Prompt):**
```cmd
set PORT=9000
start.bat
```

**Windows (PowerShell):**
```powershell
$env:PORT="9000"; .\start.bat
```

### Dashboard did not open automatically

The server is still running — open http://localhost:4173/ in your browser
manually.

### Startup fails with "Health probe timed out"

Open `start.log` in the project folder to see what went wrong (the last 30 lines
are also printed in the console window).

### Video cache folders taking up disk space

TT-Beamer caches converted MP4 animations (reversed versions for reverse
playback and 480p versions for adaptive quality) in two folders:

- `resources/.reverse-cache/`
- `resources/.proxy-cache/`

Both folders are **safe to delete** whenever the server is stopped. They are
recreated automatically when needed.

### Including browser launch details in a Windows bug report

If you need to report a Windows startup or rendering bug, set
`SSR_LOG_LAUNCH_ARGS=1` before running `start.bat`, then copy the
`[ssr-host] launch args (win32): ...` line from `start.log` into your issue.

---

## Advanced: run without the launcher

If you already have Node.js 22+, Chromium/Chrome/Edge, `ffmpeg`, and (on Linux)
`xvfb` installed, you can start the server directly:

```bash
npm ci
node server.mjs
```
