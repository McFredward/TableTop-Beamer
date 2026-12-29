#!/usr/bin/env bash
# Set up or open the dedicated TT-Beamer browser on Raspberry Pi OS.
# TT-BEAMER-PI-LAUNCHER-V2
set -euo pipefail

data_dir="${XDG_DATA_HOME:-$HOME/.local/share}/tt-beamer-output"
profile_dir="${XDG_CONFIG_HOME:-$HOME/.config}/chromium-tt-beamer-output"
saved_origin_file="$data_dir/server"
audio_binding_file="$data_dir/audio-route"
camera_info_file="$data_dir/camera-usb-info.json"
v4l2_script="$data_dir/v4l2-camera-uploader.py"
v4l2_pid_file="$data_dir/v4l2-camera-uploader.pid"
v4l2_ready_file="$data_dir/v4l2-camera.ready"
browser_pid_file="$data_dir/browser.pid"
launcher="$data_dir/setup-pi-output.sh"

fail() {
  printf 'TT-Beamer: %s\n' "$*" >&2
  exit 1
}

use_pi_desktop() {
  local session type xauth_cand
  while read -r session; do
    type=$(loginctl show-session "$session" -p Type --value)
    [[ $(loginctl show-session "$session" -p Active --value) == yes ]] || continue
    case $type in
      x11)
        DISPLAY=$(loginctl show-session "$session" -p Display --value)
        [[ -n $DISPLAY ]] || continue
        export DISPLAY
        for xauth_cand in "$HOME/.Xauthority" "$XDG_RUNTIME_DIR/gdm/Xauthority" "$XDG_RUNTIME_DIR"/xauth_*; do
          if [[ -r $xauth_cand ]]; then
            export XAUTHORITY="$xauth_cand"
            break
          fi
        done
        unset WAYLAND_DISPLAY
        return
        ;;
      wayland)
        local socket
        for socket in "$XDG_RUNTIME_DIR"/wayland-*; do
          [[ -S $socket ]] || continue
          export WAYLAND_DISPLAY=${socket##*/}
          unset DISPLAY
          return
        done
        ;;
    esac
  done < <(loginctl list-sessions --no-legend 2>/dev/null | awk -v uid="$(id -u)" '$2 == uid && $4 != "" {print $1}')
  # Fallback for minimal Linux desktops / display managers where loginctl omits Active=yes
  for socket in "$XDG_RUNTIME_DIR"/wayland-*; do
    if [[ -S $socket ]]; then
      export WAYLAND_DISPLAY=${socket##*/}
      unset DISPLAY
      return
    fi
  done
  if [[ -S /tmp/.X11-unix/X0 ]]; then
    export DISPLAY=":0"
    for xauth_cand in "$HOME/.Xauthority" "$XDG_RUNTIME_DIR/gdm/Xauthority" "$XDG_RUNTIME_DIR"/xauth_*; do
      if [[ -r $xauth_cand ]]; then
        export XAUTHORITY="$xauth_cand"
        break
      fi
    done
    unset WAYLAND_DISPLAY
    return
  fi
  fail "Sign in to the Linux desktop with the same user name and try again."
}

enable_hdmi() {
  local info
  hdmi_display=
  if [[ -n ${WAYLAND_DISPLAY:-} ]]; then
    if command -v wlr-randr >/dev/null 2>&1; then
      info=$(wlr-randr 2>/dev/null || true)
      hdmi_display=$(awk '/^HDMI-[A0-9-]+ / && !found {print $1; found=1}' <<<"$info")
      if [[ -n $hdmi_display ]]; then
        wlr-randr --output "$hdmi_display" --on --preferred 2>/dev/null || true
      else
        hdmi_display=$(awk '/^[A-Za-z0-9._-]+ / && !found {print $1; found=1}' <<<"$info")
      fi
    fi
  elif command -v xrandr >/dev/null 2>&1; then
    info=$(xrandr --query 2>/dev/null || true)
    hdmi_display=$(awk '$1 ~ /^HDMI-([A-Z]-)?[0-9]+$/ && $2 == "connected" {
      if (!first) first = $1
      if ($3 == "primary") primary = $1
      if ($0 ~ /[0-9]+x[0-9]+\+[0-9]+\+[0-9]+/ && !active) active = $1
    } END {print (primary ? primary : active ? active : first)}' <<<"$info")
    if [[ -n $hdmi_display ]]; then
      xrandr --output "$hdmi_display" --auto --primary 2>/dev/null || true
    else
      # Non-HDMI Linux PC display (e.g. DisplayPort, eDP, DVI): keep active layout and report its output name.
      hdmi_display=$(awk '$2 == "connected" {
        if (!first) first = $1
        if ($3 == "primary") primary = $1
        if ($0 ~ /[0-9]+x[0-9]+\+[0-9]+\+[0-9]+/ && !active) active = $1
      } END {print (primary ? primary : active ? active : first)}' <<<"$info")
    fi
    # Disable X11 screensaver & DPMS blanking permanently (works on HDMI, DP, eDP on any Linux PC!).
    xset s off -dpms s noblank 2>/dev/null || true
    xset s reset 2>/dev/null || true
  fi
  printf 'Display: %s\n' "${hdmi_display:-default}"
}

disable_wifi_power_save() {
  # Linux Wi-Fi power management (especially Raspberry Pi brcmfmac, plus many Intel/Realtek PC chips)
  # causes periodic 30s-2min stalls & ECONNRESET dropouts during continuous WebRTC + camera streaming.
  # Dynamically discovers ALL wireless interfaces (wlan0, wlp2s0, wlo1, etc.) so it works on any Linux PC
  # and safely no-ops on wired Ethernet hosts.
  local wireless_dir iface iw_bin nm_conf nm_content has_wifi=false
  iw_bin=$(command -v iw || command -v /usr/sbin/iw || command -v /sbin/iw || true)
  for wireless_dir in /sys/class/net/*/wireless; do
    [[ -d $wireless_dir ]] || continue
    has_wifi=true
    iface=$(basename "${wireless_dir%/wireless}")
    if [[ -n $iw_bin ]]; then
      "$iw_bin" dev "$iface" set power_save off 2>/dev/null \
        || sudo -n "$iw_bin" dev "$iface" set power_save off 2>/dev/null \
        || true
    fi
  done
  if [[ $has_wifi == true && -d /etc/NetworkManager/conf.d ]] && sudo -n true 2>/dev/null; then
    nm_conf="/etc/NetworkManager/conf.d/99-tt-beamer-wifi-powersave.conf"
    nm_content="[connection]
wifi.powersave = 2"
    if [[ ! -r $nm_conf ]] || [[ $(cat "$nm_conf" 2>/dev/null || true) != "$nm_content" ]]; then
      printf '%s\n' "$nm_content" | sudo -n tee "$nm_conf" >/dev/null 2>&1 || true
      sudo -n nmcli general reload conf >/dev/null 2>&1 || true
    fi
  fi
}

select_hdmi_sink() {
  local backend=$1 card=$2 card_number=$3
  if [[ $backend == pipewire ]]; then
    timeout -k 1 2 pw-dump 2>/dev/null
  else
    timeout -k 1 2 pactl --format=json list sinks 2>/dev/null
  fi | python3 -c '
import json
import re
import sys

backend, card, card_number = sys.argv[1:]
card_name = re.compile(r"\bvc4-?hdmi-?" + re.escape(card.removeprefix("vc4hdmi")) + r"\b")
try:
    devices = json.load(sys.stdin)
except ValueError:
    sys.exit(1)

matches = []
for device in devices:
    if backend == "pipewire":
        props = (device.get("info") or {}).get("props", {})
        if props.get("media.class") != "Audio/Sink":
            continue
        index, name = device["id"], props.get("node.name", "")
    else:
        props = device.get("properties", {})
        index, name = device["index"], device.get("name", "")
    alsa_card = str(props.get("api.alsa.pcm.card", props.get("alsa.card", "")))
    names = " ".join(str(props.get(key, "")) for key in
                     ("api.alsa.path", "api.alsa.card.name", "alsa.card_name", "alsa.long_card_name", "alsa.id"))
    if not (card_name.search(names) or (card_number and alsa_card == card_number)):
        continue
    if re.fullmatch(r"[a-zA-Z0-9_.:-]+", name):
        matches.append((not name.startswith("alsa_output."), index, name))
if matches:
    _, index, name = min(matches)
    print(index, name)
' "$backend" "$card" "$card_number"
}

prepare_hdmi_audio() {
  local port card card_number selection id name volume attempt
  audio_sink=
  if [[ ! $hdmi_display =~ ^HDMI-([A-Z]-)?([1-9][0-9]*)$ ]]; then
    if [[ -e /proc/asound/vc4hdmi0 || -e /proc/asound/vc4hdmi1 ]]; then
      printf 'Audio: no-display\n'
    else
      # Non-Pi Linux PC (DisplayPort/eDP/GNOME Wayland): keep default system audio sink untouched.
      printf 'Audio: default\n'
    fi
    return
  fi
  port=${BASH_REMATCH[2]}
  card="vc4hdmi$((port - 1))"
  if [[ ! -e "/proc/asound/$card" ]]; then
    # Non-Pi Linux PC (Intel/AMD/NVIDIA HDA HDMI audio): keep the system's default PipeWire/PulseAudio sink untouched.
    printf 'Audio: default\n'
    return
  fi
  card_number=$(readlink "/proc/asound/$card" || true)
  card_number=${card_number##*card}

  if command -v wpctl >/dev/null && command -v pw-dump >/dev/null; then
    selection=$(select_hdmi_sink pipewire "$card" "$card_number" || true)
    if [[ -z $selection && -d /proc/asound/$card ]] && command -v pw-cli >/dev/null; then
      # Some projectors have usable HDMI PCM but no WirePlumber device profile.
      # Register the stereo adapter in the current audio session.
      if timeout -k 1 2 pw-cli create-node adapter "{
          factory.name = api.alsa.pcm.sink
          node.name = ttb_hdmi_projector_$port
          node.description = \"TT-Beamer HDMI $port\"
          media.class = Audio/Sink
          api.alsa.path = \"hdmi:CARD=$card,DEV=0\"
          api.alsa.disable-mmap = true
          audio.channels = 2
          audio.position = [ FL FR ]
          audio.rate = 48000
          object.linger = true
          priority.session = 1100
        }" >/dev/null 2>&1; then
        for attempt in 1 2 3; do
          selection=$(select_hdmi_sink pipewire "$card" "$card_number" || true)
          [[ -z $selection ]] || break
          sleep 0.2
        done
      fi
    fi
    if read -r id name <<<"$selection" && [[ -n $name ]] &&
        volume=$(timeout -k 1 3 wpctl get-volume "$id" 2>/dev/null) &&
        timeout -k 1 3 wpctl set-default "$id" && timeout -k 1 3 wpctl set-mute "$id" 0; then
      if [[ ! $volume =~ ^Volume:[[:space:]]+0([.]0+)?([[:space:]]|$) ]] || timeout -k 1 3 wpctl set-volume "$id" 75%; then
        audio_sink=$name
      fi
    fi
  fi
  if [[ -z $audio_sink ]] && command -v pactl >/dev/null; then
    selection=$(select_hdmi_sink pulse "$card" "$card_number" || true)
    if read -r id name <<<"$selection" && [[ -n $name ]] &&
        volume=$(timeout -k 1 3 pactl get-sink-volume "$name" 2>/dev/null) &&
        timeout -k 1 3 pactl set-default-sink "$name" && timeout -k 1 3 pactl set-sink-mute "$name" 0; then
      if [[ $volume =~ [[:space:]][1-9][0-9]*% ]] || timeout -k 1 3 pactl set-sink-volume "$name" 75%; then
        audio_sink=$name
      fi
    fi
  fi
  if [[ -n $audio_sink ]]; then
    export PULSE_SINK=$audio_sink
    printf 'Audio: ready %s\n' "$audio_sink"
  else
    printf 'Audio: unavailable\n'
  fi
}

set_hdmi_link() {
  if [[ -n ${WAYLAND_DISPLAY:-} ]]; then
    if [[ $1 == off ]]; then
      timeout -k 1 4 wlr-randr --output "$hdmi_display" --off
    else
      timeout -k 1 4 wlr-randr --output "$hdmi_display" --on --preferred
    fi
  elif [[ $1 == off ]]; then
    timeout -k 1 4 xrandr --output "$hdmi_display" --off
  else
    timeout -k 1 4 xrandr --output "$hdmi_display" --auto --primary
  fi
}

repair_hdmi_audio() (
  local card card_number unit attempt deadline selection verified=false hdmi_disabled=false
  local services=(pipewire-pulse.service wireplumber.service pipewire.service)
  local repair_units=()
  if [[ ! $hdmi_display =~ ^HDMI-([A-Z]-)?([1-9][0-9]*)$ ]] || ! command -v aplay >/dev/null; then
    printf 'Repair: unavailable\n'
    return
  fi
  card="vc4hdmi$(( BASH_REMATCH[2] - 1 ))"
  if [[ ! -d /proc/asound/$card ]]; then
    printf 'Repair: unavailable\n'
    return
  fi

  for unit in pipewire-pulse.socket pipewire.socket "${services[@]}"; do
    if timeout -k 1 2 systemctl --user is-active --quiet "$unit"; then repair_units+=("$unit"); fi
  done
  restore_audio_units() {
    if (( ${#repair_units[@]} )); then
      timeout -k 1 4 systemctl --user start --no-block "${repair_units[@]}" 2>/dev/null || true
    fi
  }
  restore_after_repair() {
    if [[ $hdmi_disabled == true ]]; then set_hdmi_link on || true; fi
    restore_audio_units
  }
  trap restore_after_repair EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if (( ${#repair_units[@]} )); then
    timeout -k 1 4 systemctl --user stop --no-block "${repair_units[@]}" 2>/dev/null || true
    # A stalled PulseAudio bridge can hold the PCM through a normal stop.
    for attempt in {1..10}; do
      if ! timeout -k 1 2 systemctl --user show -p ActiveState --value "${repair_units[@]}" | grep -E '^(active|deactivating|activating)$' >/dev/null; then break; fi
      if (( attempt >= 5 )); then
        for unit in "${services[@]}"; do
          if [[ $(timeout -k 1 2 systemctl --user show -p SubState --value "$unit") == stop-sigterm ]]; then
            timeout -k 1 2 systemctl --user kill --kill-whom=main --signal=KILL "$unit" 2>/dev/null || true
          fi
        done
      fi
      sleep .3
    done
  fi

  # A working PCM stream does not guarantee that the display is receiving audio.
  # Cycle the display link before priming its PCM and bringing back PipeWire.
  hdmi_disabled=true
  if set_hdmi_link off; then
    sleep 1.5
    if set_hdmi_link on; then
      hdmi_disabled=false
      sleep 2
      if timeout -k 1 4 aplay -q -D "hdmi:CARD=$card,DEV=0" -t raw -f S16_LE -c 2 -r 48000 -d 1 /dev/zero; then
        verified=true
      fi
    fi
  fi
  restore_after_repair
  trap - EXIT
  if (( ${#repair_units[@]} )) && command -v wpctl >/dev/null; then
    card_number=$(readlink "/proc/asound/$card" || true)
    card_number=${card_number##*card}
    deadline=$((SECONDS + 7))
    while (( SECONDS < deadline )); do
      selection=$(select_hdmi_sink pipewire "$card" "$card_number" || true)
      [[ $selection != *' alsa_output.'* ]] || break
      sleep .35
    done
  fi
  printf 'Repair: %s\n' "$([[ $verified == true ]] && printf ready || printf unavailable)"
)

camera_permission() {
  python3 - "$profile_dir/Default/Preferences" "$origin" "$1" <<'PY'
import json
import os
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile

path = Path(sys.argv[1])
preferences = json.loads(path.read_text()) if path.exists() else {}
settings = preferences.setdefault("profile", {}).setdefault("content_settings", {}).setdefault("exceptions", {})
camera = settings.setdefault("media_stream_camera", {})
key = sys.argv[2] + ",*"
if sys.argv[3] == "check":
    sys.exit(0 if camera.get(key, {}).get("setting") == 1 else 1)
camera[key] = {"setting": 1}
path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
with NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as output:
    json.dump(preferences, output)
os.replace(output.name, path)
PY
}

probe_usb_cameras() {
  timeout -k 1 5 python3 - "$camera_info_file" <<'PY' 2>/dev/null || printf '{"ready":[],"busy":[],"wedged":[],"usbDevices":[],"usbDevNames":[],"usbBusDev":[],"usbAncestors":[],"cameraInfo":null}\n'
import errno
import fcntl
import glob
import json
import os
import re
import struct
import sys

info_file = sys.argv[1]
saved_info = None
try:
    if os.path.isfile(info_file):
        saved_info = json.loads(open(info_file).read())
except Exception:
    saved_info = None

VIDIOC_QUERYCAP = 0x80685600
V4L2_CAP_VIDEO_CAPTURE = 0x00000001
V4L2_CAP_DEVICE_CAPS = 0x80000000
V4L2_CAP_META_CAPTURE = 0x00800000
INTERNAL_HINTS = ("bcm2835", "pispbe", "rp1-cfe", "rpi-hevc", "hevc-dec", "unicam", "fe00b840")

ready, busy, wedged = [], [], []
usb_devices, usb_dev_names, usb_bus_dev, usb_ancestors = [], [], [], []
camera_info = None

def read_text(path):
    try:
        return open(path).read().strip()
    except OSError:
        return ""

def is_net_or_storage_usb_device(usb_root):
    for iface in glob.glob(os.path.join(usb_root, "*:*")):
        if os.path.isdir(os.path.join(iface, "net")) or os.path.isdir(os.path.join(iface, "block")):
            return True
        cls = read_text(os.path.join(iface, "bInterfaceClass")).lower()
        if cls in ("02", "08", "e0"):
            return True
    return False

def collect_usb_ancestors(usb_root):
    cur = os.path.realpath(usb_root)
    chain = []
    for _ in range(8):
        if os.path.isfile(os.path.join(cur, "authorized")) or os.path.isfile(os.path.join(cur, "power", "control")):
            if cur not in chain:
                chain.append(cur)
        parent = os.path.dirname(cur)
        if not parent or parent == cur:
            break
        cur = parent
    return chain

def inspect_camera_topology(usb_root):
    real = os.path.realpath(usb_root)
    dev_name = os.path.basename(real)
    parent_dir = os.path.dirname(real)
    parent_name = os.path.basename(parent_dir)
    port_num = ""
    m = re.search(r"[.-](\d+)$", dev_name)
    if m:
        port_num = m.group(1)
    ctrl_driver = ""
    ctrl_dev = ""
    cur = parent_dir
    for _ in range(8):
        drv_link = os.path.join(cur, "driver")
        if os.path.islink(drv_link):
            drv_real = os.path.realpath(drv_link)
            drv_base = os.path.basename(drv_real).lower()
            if any(k in drv_base for k in ("xhci", "dwc2", "dwc_otg", "ehci", "ohci")):
                ctrl_driver = drv_real
                ctrl_dev = os.path.basename(cur)
                break
        nxt = os.path.dirname(cur)
        if not nxt or nxt == cur:
            break
        cur = nxt
    return {
        "usbPath": f"/sys/bus/usb/devices/{dev_name}" if os.path.exists(f"/sys/bus/usb/devices/{dev_name}") else real,
        "devName": dev_name,
        "parentHub": f"/sys/bus/usb/devices/{parent_name}" if os.path.exists(f"/sys/bus/usb/devices/{parent_name}") else parent_dir,
        "parentHubName": parent_name,
        "portNum": port_num,
        "busNum": read_text(os.path.join(real, "busnum")),
        "vendorId": read_text(os.path.join(real, "idVendor")).lower(),
        "productId": read_text(os.path.join(real, "idProduct")).lower(),
        "controllerDriver": ctrl_driver,
        "controllerDev": ctrl_dev,
    }

def register_usb_root(usb_root):
    global camera_info
    real = os.path.realpath(usb_root)
    if not os.path.isfile(os.path.join(real, "authorized")) or is_net_or_storage_usb_device(real):
        return
    dev_name = os.path.basename(real)
    sys_path = f"/sys/bus/usb/devices/{dev_name}" if os.path.exists(f"/sys/bus/usb/devices/{dev_name}") else real
    if sys_path not in usb_devices:
        usb_devices.append(sys_path)
        usb_dev_names.append(dev_name)
        try:
            bus = int(read_text(os.path.join(real, "busnum")))
            dev = int(read_text(os.path.join(real, "devnum")))
            usb_bus_dev.append(f"/dev/bus/usb/{bus:03d}/{dev:03d}")
        except (OSError, ValueError):
            pass
        for anc in collect_usb_ancestors(real):
            if anc not in usb_ancestors:
                usb_ancestors.append(anc)
        if camera_info is None:
            camera_info = inspect_camera_topology(real)

# 1. Discover USB Video Class (0e) devices directly in sysfs
for iface in sorted(glob.glob("/sys/bus/usb/devices/*:*")):
    if read_text(os.path.join(iface, "bInterfaceClass")).lower() != "0e":
        continue
    register_usb_root(os.path.dirname(os.path.realpath(iface)))

# 2. Also match any device matching our previously remembered camera VID:PID
#    (catches wedged/unconfigured USB webcams whose 0e interface failed to bind!)
if saved_info and saved_info.get("vendorId") and saved_info.get("productId"):
    sv, sp = saved_info["vendorId"].lower(), saved_info["productId"].lower()
    for dev_dir in sorted(glob.glob("/sys/bus/usb/devices/*")):
        if ":" in os.path.basename(dev_dir):
            continue
        if read_text(os.path.join(dev_dir, "idVendor")).lower() == sv and read_text(os.path.join(dev_dir, "idProduct")).lower() == sp:
            register_usb_root(dev_dir)

# 3. Probe V4L2 video capture nodes backed by USB
for sys_node in sorted(glob.glob("/sys/class/video4linux/video*"), key=lambda p: int(p.rsplit("video", 1)[1]) if p.rsplit("video", 1)[1].isdigit() else 9999):
    name = os.path.basename(sys_node)
    dev_path = f"/dev/{name}"
    real = os.path.realpath(os.path.join(sys_node, "device")) if os.path.exists(os.path.join(sys_node, "device")) else ""
    low = real.lower()
    if "/usb" not in low or any(h in low for h in INTERNAL_HINTS):
        continue
    # Walk up from V4L2 interface to find parent USB device node
    cur = real
    for _ in range(5):
        if os.path.isfile(os.path.join(cur, "idVendor")) and os.path.isfile(os.path.join(cur, "authorized")):
            register_usb_root(cur)
            break
        nxt = os.path.dirname(cur)
        if not nxt or nxt == cur:
            break
        cur = nxt
    idx = read_text(os.path.join(sys_node, "index"))
    if idx and idx != "0":
        continue
    try:
        fd = os.open(dev_path, os.O_RDWR | os.O_NONBLOCK)
    except OSError as exc:
        if exc.errno == errno.EBUSY:
            busy.append(dev_path)
        else:
            wedged.append(dev_path)
        continue
    try:
        buf = bytearray(104)
        fcntl.ioctl(fd, VIDIOC_QUERYCAP, buf)
        caps, dev_caps = struct.unpack_from("<II", buf, 84)
        eff = dev_caps if (caps & V4L2_CAP_DEVICE_CAPS) else caps
        if (eff & V4L2_CAP_VIDEO_CAPTURE) and not (eff & V4L2_CAP_META_CAPTURE):
            ready.append(dev_path)
    except OSError as exc:
        if exc.errno == errno.EBUSY:
            busy.append(dev_path)
        else:
            wedged.append(dev_path)
    finally:
        os.close(fd)

# Persist camera USB topology whenever detected so future recovery knows exact hub/port/controller
if camera_info and (ready or not saved_info):
    try:
        os.makedirs(os.path.dirname(info_file), exist_ok=True)
        tmp = info_file + ".tmp"
        with open(tmp, "w") as out:
            json.dump(camera_info, out)
        os.replace(tmp, info_file)
    except OSError:
        pass

print(json.dumps({
    "ready": ready,
    "busy": busy,
    "wedged": wedged,
    "usbDevices": usb_devices,
    "usbDevNames": usb_dev_names,
    "usbBusDev": usb_bus_dev,
    "usbAncestors": usb_ancestors,
    "cameraInfo": camera_info or saved_info,
}))
PY
}

find_safe_usb_reset_targets() {
  timeout -k 1 5 python3 - "$camera_info_file" <<'PY' 2>/dev/null || printf '{"uhubctlTargets":[],"safeHubs":[],"safeControllers":[]}\n'
import glob
import json
import os
import sys

info_file = sys.argv[1]
saved = None
try:
    if os.path.isfile(info_file):
        saved = json.loads(open(info_file).read())
except Exception:
    saved = None

def read_text(path):
    try:
        return open(path).read().strip()
    except OSError:
        return ""

# A USB hub or host controller is ONLY safe to power-cycle/rebind when ZERO descendant devices
# are network adapters (net/, class 02/e0) or block/mass-storage drives (block/, class 08).
def subtree_is_safe(root_path):
    real_root = os.path.realpath(root_path)
    if not os.path.isdir(real_root):
        return False
    for dirpath, dirnames, _ in os.walk(real_root, followlinks=False):
        if "net" in dirnames or "block" in dirnames:
            return False
        base = os.path.basename(dirpath)
        if ":" in base:
            cls = read_text(os.path.join(dirpath, "bInterfaceClass")).lower()
            if cls in ("02", "08", "e0"):
                return False
        # Do not recurse indefinitely into driver/subsystem/firmware metadata dirs
        dirnames[:] = [d for d in dirnames if d not in ("driver", "subsystem", "firmware_node", "power", "ep_00") and not d.startswith("ep_")]
    return True

uhubctl_targets = []
safe_hubs = []
safe_controllers = []
seen_hubs = set()
seen_ctrls = set()

def add_hub(hub_path, port_num=""):
    if not hub_path or not os.path.isdir(hub_path):
        return
    real = os.path.realpath(hub_path)
    if real in seen_hubs:
        return
    if not os.path.isfile(os.path.join(real, "authorized")):
        return
    if not subtree_is_safe(real):
        return
    seen_hubs.add(real)
    hub_name = os.path.basename(real)
    sys_hub = f"/sys/bus/usb/devices/{hub_name}" if os.path.exists(f"/sys/bus/usb/devices/{hub_name}") else real
    safe_hubs.append(sys_hub)
    if hub_name and not hub_name.startswith("usb"):
        uhubctl_targets.append({"hub": hub_name, "port": port_num})
    elif hub_name.startswith("usb"):
        uhubctl_targets.append({"hub": hub_name.removeprefix("usb"), "port": port_num})

def add_controller(driver_dir, dev_name):
    if not driver_dir or not dev_name:
        return
    key = (driver_dir, dev_name)
    if key in seen_ctrls:
        return
    unbind_path = os.path.join(driver_dir, "unbind")
    bind_path = os.path.join(driver_dir, "bind")
    dev_path = os.path.join(driver_dir, dev_name)
    if not (os.path.exists(unbind_path) and os.path.exists(bind_path) and os.path.isdir(dev_path)):
        return
    if not subtree_is_safe(dev_path):
        return
    seen_ctrls.add(key)
    safe_controllers.append({"driver": driver_dir, "dev": dev_name})

# 1. Prioritize the camera's remembered parent hub & USB host controller first!
if saved:
    add_hub(saved.get("parentHub", ""), saved.get("portNum", ""))
    add_controller(saved.get("controllerDriver", ""), saved.get("controllerDev", ""))

# 2. Discover other safe non-network, non-storage USB hubs (downstream hubs before root hubs)
hub_candidates = []
for dev_dir in sorted(glob.glob("/sys/bus/usb/devices/*")):
    base = os.path.basename(dev_dir)
    if ":" in base:
        continue
    dev_cls = read_text(os.path.join(dev_dir, "bDeviceClass")).lower()
    if dev_cls == "09":
        # Prioritize non-root hubs (e.g. 1-1) ahead of root hubs (usb1)
        hub_candidates.append((1 if base.startswith("usb") else 0, dev_dir))
for _, hub_dir in sorted(hub_candidates):
    add_hub(hub_dir)

# 3. Discover other safe USB host controllers (Pi 4 VL805 PCI xhci_hcd, Pi 5 RP1 platform xhci-hcd, etc.)
for drv_glob in (
    "/sys/bus/platform/drivers/xhci-hcd",
    "/sys/bus/pci/drivers/xhci_hcd",
    "/sys/bus/platform/drivers/dwc2",
):
    if not os.path.isdir(drv_glob):
        continue
    for entry in sorted(os.listdir(drv_glob)):
        if entry in ("module", "bind", "unbind", "new_id", "remove_id", "uevent"):
            continue
        entry_path = os.path.join(drv_glob, entry)
        if os.path.islink(entry_path) and os.path.isdir(entry_path) and os.path.islink(os.path.join(entry_path, "driver")):
            add_controller(drv_glob, entry)

print(json.dumps({
    "uhubctlTargets": uhubctl_targets,
    "safeHubs": safe_hubs,
    "safeControllers": safe_controllers,
}))
PY
}

server_camera_is_streaming() {
  local payload
  payload=$(curl -fsS --connect-timeout 2 --max-time 3 "$origin/api/camera/status" 2>/dev/null) || return 1
  python3 - "$payload" <<'PY'
import json, sys
try:
    data = json.loads(sys.argv[1])
except Exception:
    sys.exit(1)
sys.exit(0 if data.get("status") == "streaming" else 1)
PY
}

camera_probe_field() {
  python3 - "$1" "$2" <<'PY'
import json, sys
data = json.loads(sys.argv[1])
vals = data.get(sys.argv[2]) or []
for item in vals:
    print(item)
PY
}

disable_camera_usb_autosuspend() {
  local probe_json=${1:-} usb_dev rule_file rule_content vid pid
  [[ -n $probe_json ]] || probe_json=$(probe_usb_cameras)
  # Disable USB autosuspend on the camera AND every parent USB hub up to the root hub!
  while IFS= read -r usb_dev; do
    [[ -n $usb_dev ]] || continue
    if [[ -e "$usb_dev/power/control" ]]; then
      if [[ -w "$usb_dev/power/control" ]]; then
        printf 'on' > "$usb_dev/power/control" 2>/dev/null || true
      elif sudo -n true 2>/dev/null; then
        printf 'on' | sudo -n tee "$usb_dev/power/control" >/dev/null 2>&1 || true
      fi
    fi
    if [[ -e "$usb_dev/power/autosuspend" ]]; then
      if [[ -w "$usb_dev/power/autosuspend" ]]; then
        printf '%s' '-1' > "$usb_dev/power/autosuspend" 2>/dev/null || true
      elif sudo -n true 2>/dev/null; then
        printf '%s' '-1' | sudo -n tee "$usb_dev/power/autosuspend" >/dev/null 2>&1 || true
      fi
    fi
    for lpm in usb3_hardware_lpm_u1 usb3_hardware_lpm_u2; do
      if [[ -e "$usb_dev/power/$lpm" ]]; then
        if [[ -w "$usb_dev/power/$lpm" ]]; then
          printf 'disabled' > "$usb_dev/power/$lpm" 2>/dev/null || true
        elif sudo -n true 2>/dev/null; then
          printf 'disabled' | sudo -n tee "$usb_dev/power/$lpm" >/dev/null 2>&1 || true
        fi
      fi
    done
  done < <(camera_probe_field "$probe_json" usbAncestors; camera_probe_field "$probe_json" usbDevices)

  # Install a persistent udev rule (idempotently) so the kernel NEVER puts the board camera
  # into USB autosuspend during long idle periods across reboots.
  if sudo -n true 2>/dev/null; then
    rule_file="/etc/udev/rules.d/99-tt-beamer-camera-power.rules"
    read -r vid pid < <(python3 - "$probe_json" <<'PY' 2>/dev/null || true
import json, sys
info = (json.loads(sys.argv[1]).get("cameraInfo") or {})
print(info.get("vendorId", ""), info.get("productId", ""))
PY
    )
    rule_content="# TT-Beamer: keep USB board cameras & hubs awake (prevent idle USB disconnect)
ACTION==\"add\", SUBSYSTEM==\"usb\", ATTR{bInterfaceClass}==\"0e\", TEST==\"../power/control\", ATTR{../power/control}=\"on\", ATTR{../power/autosuspend}=\"-1\""
    if [[ -n ${vid:-} && -n ${pid:-} && $vid =~ ^[0-9a-f]{4}$ && $pid =~ ^[0-9a-f]{4}$ ]]; then
      rule_content="$rule_content
ACTION==\"add\", SUBSYSTEM==\"usb\", ATTR{idVendor}==\"$vid\", ATTR{idProduct}==\"$pid\", TEST==\"power/control\", ATTR{power/control}=\"on\", ATTR{power/autosuspend}=\"-1\""
    fi
    if [[ ! -r $rule_file ]] || [[ $(cat "$rule_file" 2>/dev/null || true) != "$rule_content" ]]; then
      printf '%s\n' "$rule_content" | sudo -n tee "$rule_file" >/dev/null 2>&1 || true
      sudo -n udevadm control --reload-rules >/dev/null 2>&1 || true
    fi

    # On USB 3.0 SuperSpeed UVC cameras (e.g. 32e4:0678 on Raspberry Pi 5 xhci-hcd),
    # sysfs `usb3_hardware_lpm_u1` stays `enabled` and causes permanent `-110 (ETIMEDOUT)`
    # camera DSP lockups during UVC control transfers. Persistently disable USB 3.0 LPM
    # for this exact VID:PID via kernel quirk `usbcore.quirks=VID:PID:k` (USB_QUIRK_NO_LPM).
    if [[ -n ${vid:-} && -n ${pid:-} && $vid =~ ^[0-9a-f]{4}$ && $pid =~ ^[0-9a-f]{4}$ ]]; then
      local cmdline_file="" usb_speed=""
      usb_speed=$(python3 - "$probe_json" <<'PY' 2>/dev/null || true
import json, os, sys
devs = json.loads(sys.argv[1]).get("usbDevices") or []
for d in devs:
    p = os.path.join(d, "speed")
    if os.path.isfile(p):
        try:
            print(open(p).read().strip())
            break
        except OSError:
            pass
PY
      )
      if [[ -r /boot/firmware/cmdline.txt ]]; then
        cmdline_file="/boot/firmware/cmdline.txt"
      elif [[ -r /boot/cmdline.txt ]]; then
        cmdline_file="/boot/cmdline.txt"
      fi
      if [[ -n $cmdline_file && ${usb_speed:-0} =~ ^[0-9]+$ && ${usb_speed:-0} -ge 5000 ]]; then
        sudo -n python3 - "$cmdline_file" "${vid}:${pid}:k" <<'PY' 2>/dev/null || true
import re, sys
path, entry = sys.argv[1], sys.argv[2]
raw = open(path, "r", encoding="utf-8").read().strip()
if not raw:
    sys.exit(0)
if re.search(r'(?:^|,)%s(?:,|\s|$)' % re.escape(entry), raw):
    sys.exit(0)
if "usbcore.quirks=" in raw:
    updated = re.sub(r'(usbcore\.quirks=\S+)', r'\1,' + entry, raw, count=1)
else:
    updated = f"{raw} usbcore.quirks={entry}"
tmp = path + ".ttb.tmp"
with open(tmp, "w", encoding="utf-8") as f:
    f.write(updated + "\n")
import os
os.replace(tmp, path)
PY
      elif [[ -z $cmdline_file && -d /etc/modprobe.d && ${usb_speed:-0} =~ ^[0-9]+$ && ${usb_speed:-0} -ge 5000 ]]; then
        local quirk_conf="/etc/modprobe.d/99-tt-beamer-camera-quirks.conf"
        local quirk_line="options usbcore quirks=${vid}:${pid}:k"
        if [[ ! -r $quirk_conf ]] || ! grep -Fq -- "${vid}:${pid}:k" "$quirk_conf" 2>/dev/null; then
          printf '# TT-Beamer: disable USB 3.0 LPM on SuperSpeed UVC camera\n%s\n' "$quirk_line" | sudo -n tee "$quirk_conf" >/dev/null 2>&1 || true
        fi
      fi
    fi
  fi
}

stop_v4l2_uploader() {
  local up_pid="" attempt
  if [[ -r $v4l2_pid_file ]]; then
    up_pid=$(tr -dc '0-9' <"$v4l2_pid_file" 2>/dev/null || true)
  fi
  if [[ -n $up_pid ]] && kill -0 "$up_pid" 2>/dev/null; then
    kill -TERM "$up_pid" 2>/dev/null || true
    for attempt in {1..15}; do
      kill -0 "$up_pid" 2>/dev/null || break
      sleep 0.15
    done
    kill -KILL "$up_pid" 2>/dev/null || true
  fi
  rm -f -- "$v4l2_pid_file" "$v4l2_ready_file" 2>/dev/null || true
}

v4l2_uploader_active_or_fallback() {
  local up_pid=""
  if [[ -r $v4l2_pid_file ]]; then
    up_pid=$(tr -dc '0-9' <"$v4l2_pid_file" 2>/dev/null || true)
    if [[ -n $up_pid ]] && kill -0 "$up_pid" 2>/dev/null; then
      return 0
    fi
  fi
  if [[ -r $v4l2_ready_file ]] && grep -qx 'fallback' "$v4l2_ready_file" 2>/dev/null; then
    return 0
  fi
  return 1
}

sync_v4l2_uploader() {
  mkdir -p "$data_dir"
  local tmp
  tmp=$(mktemp "$data_dir/.v4l2-uploader.XXXXXX" 2>/dev/null) || return 0
  if curl -fsS --connect-timeout 2 --max-time 4 "$origin/scripts/v4l2-camera-uploader.py" 2>/dev/null \
      | tr -d '\r' > "$tmp" \
      && [[ -s $tmp ]] \
      && head -n 1 "$tmp" | grep -q '^#!/usr/bin/env python3$' \
      && python3 -m py_compile "$tmp" 2>/dev/null; then
    chmod 700 "$tmp" 2>/dev/null || true
    mv -f -- "$tmp" "$v4l2_script"
    return 0
  fi
  rm -f -- "$tmp" 2>/dev/null || true
}

start_v4l2_uploader() {
  local watch_pid=${1:-} attempt up_pid state
  [[ -r $v4l2_script ]] || return 0
  stop_v4l2_uploader
  rm -f -- "$v4l2_ready_file" 2>/dev/null || true
  local args=(--origin "$origin" --pid-file "$v4l2_pid_file" --ready-file "$v4l2_ready_file")
  if [[ -n $watch_pid ]]; then
    args+=(--browser-pid "$watch_pid")
  else
    rm -f -- "$browser_pid_file" 2>/dev/null || true
    args+=(--browser-pid-file "$browser_pid_file")
  fi
  nohup python3 "$v4l2_script" "${args[@]}" </dev/null >"$data_dir/v4l2-camera.log" 2>&1 &
  up_pid=$!
  # Wait up to 2.5s for native V4L2 MJPG capture to claim the camera (or exit with code 3 fallback)
  # BEFORE launching Chromium so VideoCaptureService never opens /dev/video0 at 4K@30fps.
  for attempt in {1..25}; do
    if [[ -r $v4l2_ready_file ]]; then
      state=$(tr -d '\r\n' <"$v4l2_ready_file" 2>/dev/null || true)
      if [[ $state == ready || $state == fallback ]]; then
        break
      fi
    fi
    kill -0 "$up_pid" 2>/dev/null || break
    sleep 0.1
  done
}

release_stale_camera_holders() {
  stop_v4l2_uploader
  local dev holders pid comm
  for dev in /dev/video*; do
    [[ -c $dev ]] || continue
    holders=$(python3 - "$dev" <<'PY' 2>/dev/null || true
import os, sys
target = os.path.realpath(sys.argv[1])
uid = os.getuid()
for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    p = f"/proc/{entry}"
    try:
        if os.stat(p).st_uid != uid:
            continue
        comm = open(f"{p}/comm").read().strip()
        for fd in os.listdir(f"{p}/fd"):
            try:
                if os.path.realpath(f"{p}/fd/{fd}") == target:
                    print(entry, comm)
                    break
            except OSError:
                pass
    except OSError:
        pass
PY
    )
    while read -r pid comm; do
      [[ -n ${pid:-} ]] || continue
      if [[ $comm == wireplumber ]]; then
        timeout -k 1 4 systemctl --user restart wireplumber.service 2>/dev/null || true
      elif [[ $comm == ustreamer || $comm == ffmpeg || $comm == chromium* ]]; then
        kill -TERM "$pid" 2>/dev/null || true
      fi
    done <<<"$holders"
  done
}

wait_for_ready_usb_camera() {
  local attempts=${1:-10} interval=${2:-0.35} settle=${3:-0} step
  sudo -n udevadm settle --timeout=2 >/dev/null 2>&1 || true
  for (( step = 1; step <= attempts; step++ )); do
    sleep "$interval"
    last_probe_json=$(probe_usb_cameras)
    last_ready_camera=$(camera_probe_field "$last_probe_json" ready | head -n 1 || true)
    if [[ -n $last_ready_camera ]]; then
      if [[ $settle != 0 && $settle != 0.0 ]]; then
        # Embedded DSP/HDMI USB cameras (e.g. 32e4:0678) briefly re-enumerate 3-4s after
        # first cold-boot appearance while their sensor initializes; wait briefly & re-verify.
        sleep "$settle"
        sudo -n udevadm settle --timeout=2 >/dev/null 2>&1 || true
        last_probe_json=$(probe_usb_cameras)
        last_ready_camera=$(camera_probe_field "$last_probe_json" ready | head -n 1 || true)
        if [[ -z $last_ready_camera ]]; then
          continue
        fi
      fi
      disable_camera_usb_autosuspend "$last_probe_json"
      return 0
    fi
  done
  return 1
}

power_cycle_safe_usb_hubs() {
  local targets_json=$1
  # Hardware 5V VBUS USB Port Power-Cycle across ALL safe hubs simultaneously!
  # Required on Pi 4B & Pi 5 where sibling USB2+USB3 hubs share a ganged 5V VBUS switch.
  # Prefers Linux 6.x native sysfs port `disable` (clean hub-driver VBUS drop, proven on Pi 5)
  # and falls back to raw USBDEVFS_CONTROL CLEAR_FEATURE/SET_FEATURE(PORT_POWER).
  sudo -n python3 - "$targets_json" <<'PY' 2>/dev/null || printf '0\n'
import fcntl
import glob
import json
import os
import struct
import sys
import time

targets = json.loads(sys.argv[1])
safe_hubs = targets.get("safeHubs") or []
if not safe_hubs:
    print("0")
    sys.exit(0)

# Method 1: Linux 6.x native sysfs `usb*-port*/disable` on all safe hubs simultaneously
disable_files = []
for hub_dir in safe_hubs:
    for p in sorted(glob.glob(os.path.join(hub_dir, "*:*", "*-port*", "disable"))):
        if os.path.isfile(p) and p not in disable_files:
            disable_files.append(p)

if disable_files:
    cycled = 0
    try:
        for p in disable_files:
            try:
                with open(p, "w") as f:
                    f.write("1\n")
                cycled += 1
            except OSError:
                pass
        if cycled > 0:
            time.sleep(2.5)
    finally:
        for p in disable_files:
            try:
                with open(p, "w") as f:
                    f.write("0\n")
            except OSError:
                pass
    if cycled > 0:
        print(str(cycled))
        sys.exit(0)

# Method 2: Raw USBDEVFS_CONTROL PORT_POWER (feature 8) across all safe hubs simultaneously
CTRL_STRUCT = struct.Struct("@BBHHHIP")
USBDEVFS_CONTROL = (3 << 30) | (CTRL_STRUCT.size << 16) | (ord("U") << 8) | 0
USB_RT_PORT = 0x23
USB_REQ_CLEAR_FEATURE = 0x01
USB_REQ_SET_FEATURE = 0x03
USB_PORT_FEAT_POWER = 8

def read_int(path, default=0):
    try:
        return int(open(path).read().strip())
    except (OSError, ValueError):
        return default

hub_handles = []
for hub_dir in safe_hubs:
    bus = read_int(os.path.join(hub_dir, "busnum"))
    dev = read_int(os.path.join(hub_dir, "devnum"))
    ports = read_int(os.path.join(hub_dir, "maxchild"))
    if bus <= 0 or dev <= 0 or ports <= 0:
        continue
    bus_path = f"/dev/bus/usb/{bus:03d}/{dev:03d}"
    if not os.path.exists(bus_path):
        continue
    try:
        fd = os.open(bus_path, os.O_RDWR)
        hub_handles.append((fd, ports, hub_dir))
    except OSError:
        pass

if not hub_handles:
    print("0")
    sys.exit(0)

cycled_ports = 0
try:
    for fd, ports, _ in hub_handles:
        for port in range(1, ports + 1):
            try:
                buf = bytearray(CTRL_STRUCT.pack(USB_RT_PORT, USB_REQ_CLEAR_FEATURE, USB_PORT_FEAT_POWER, port, 0, 1000, 0))
                fcntl.ioctl(fd, USBDEVFS_CONTROL, buf)
                cycled_ports += 1
            except OSError:
                pass
    if cycled_ports > 0:
        time.sleep(2.5)
    for fd, ports, _ in hub_handles:
        for port in range(1, ports + 1):
            try:
                buf = bytearray(CTRL_STRUCT.pack(USB_RT_PORT, USB_REQ_SET_FEATURE, USB_PORT_FEAT_POWER, port, 0, 1000, 0))
                fcntl.ioctl(fd, USBDEVFS_CONTROL, buf)
            except OSError:
                pass
finally:
    for fd, _, _ in hub_handles:
        try:
            os.close(fd)
        except OSError:
            pass

print(str(cycled_ports))
PY
}

collect_camera_diag_token() {
  local targets_json=${1:-'{}'} power_cycled=${2:-0}
  timeout -k 1 4 python3 - "$targets_json" "$power_cycled" "$data_dir/camera-heal.log" <<'PY' 2>/dev/null || printf 'no-usb-camera\n'
import glob
import json
import os
import re
import subprocess
import sys

targets = {}
try:
    targets = json.loads(sys.argv[1])
except Exception:
    pass
pc = sys.argv[2]
log_file = sys.argv[3]

def read_text(path):
    try:
        return open(path).read().replace("\x00", "").strip()
    except OSError:
        return ""

model_raw = read_text("/proc/device-tree/model").lower()
if "pi 5" in model_raw:
    model = "pi5"
elif "pi 4" in model_raw:
    model = "pi4"
elif "pi 3" in model_raw:
    model = "pi3"
elif "zero 2" in model_raw:
    model = "piz2"
elif "raspberry" in model_raw:
    model = "pi"
else:
    model = "linux"

all_videos = sorted(glob.glob("/sys/class/video4linux/video*"))
usb_videos = [v for v in all_videos if "/usb" in (os.path.realpath(os.path.join(v, "device")) if os.path.exists(os.path.join(v, "device")) else "").lower()]
uvc_ifaces = []
for iface in glob.glob("/sys/bus/usb/devices/*:*"):
    if read_text(os.path.join(iface, "bInterfaceClass")).lower() == "0e":
        uvc_ifaces.append(os.path.basename(iface))

usb_ids = []
for dev in sorted(glob.glob("/sys/bus/usb/devices/*")):
    if ":" in os.path.basename(dev):
        continue
    vid = read_text(os.path.join(dev, "idVendor")).lower()
    pid = read_text(os.path.join(dev, "idProduct")).lower()
    if vid and pid and vid != "1d6b":
        pair = f"{vid}:{pid}"
        if pair not in usb_ids:
            usb_ids.append(pair)

dmesg_out = ""
try:
    dmesg_out = subprocess.check_output(["sudo", "-n", "dmesg"], stderr=subprocess.DEVNULL, timeout=2).decode("utf-8", "ignore")
except Exception:
    pass
usb_lines = [ln for ln in dmesg_out.splitlines() if re.search(r"usb|uvc|video|xhci|dwc|over.?current", ln, re.I)][-25:]
dmesg_tag = "ok"
joined = "\n".join(usb_lines).lower()
if "over-current" in joined or "overcurrent" in joined:
    dmesg_tag = "overcurrent"
elif "error -71" in joined or "err -71" in joined:
    dmesg_tag = "err71"
elif "error -110" in joined or "err -110" in joined:
    dmesg_tag = "err110"
elif "error -32" in joined or "err -32" in joined:
    dmesg_tag = "err32"
elif "unable to enumerate" in joined:
    dmesg_tag = "noenum"
elif "uvcvideo" in joined and ("failed" in joined or "error" in joined):
    dmesg_tag = "uvcerr"
elif "disconnect" in joined:
    dmesg_tag = "disc"

# Write full readable log on the Pi for deeper inspection if needed
try:
    os.makedirs(os.path.dirname(log_file), exist_ok=True)
    with open(log_file, "w") as f:
        f.write(f"model: {model_raw}\n")
        f.write(f"all_videos: {[os.path.basename(v) for v in all_videos]}\n")
        f.write(f"usb_videos: {[os.path.basename(v) for v in usb_videos]}\n")
        f.write(f"uvc_ifaces: {uvc_ifaces}\n")
        f.write(f"usb_ids: {usb_ids}\n")
        f.write(f"targets: {json.dumps(targets)}\n")
        f.write(f"power_cycled_ports: {pc}\n")
        f.write("--- dmesg ---\n" + "\n".join(usb_lines) + "\n")
except OSError:
    pass

h_cnt = len(targets.get("safeHubs") or [])
c_cnt = len(targets.get("safeControllers") or [])
ids_part = ".".join(usb_ids[:4]) if usb_ids else "none"
token = f"{model}_v{len(usb_videos)}/{len(all_videos)}_u{len(uvc_ifaces)}_h{h_cnt}_c{c_cnt}_pc{pc}_dm-{dmesg_tag}_usb-{ids_part}"
token = re.sub(r"[^a-z0-9_./:-]", "", token.lower())[:120]
print(token or "no-usb-camera")
PY
}

heal_usb_camera() {
  local force_reset=${1:-false}
  local probe_json first_ready first_busy first_wedged usb_dev dev_name bus_dev targets_json hub port ctrl_driver ctrl_dev pc_count=0 diag_token
  last_probe_json=""
  last_ready_camera=""
  probe_json=$(probe_usb_cameras)
  disable_camera_usb_autosuspend "$probe_json"
  first_ready=$(camera_probe_field "$probe_json" ready | head -n 1 || true)
  first_busy=$(camera_probe_field "$probe_json" busy | head -n 1 || true)
  first_wedged=$(camera_probe_field "$probe_json" wedged | head -n 1 || true)

  if [[ $force_reset == false && -n $first_ready && -z $first_busy && -z $first_wedged ]]; then
    camera_status="ready $first_ready"
    printf 'Camera: %s\n' "$camera_status"
    return
  fi

  release_stale_camera_holders
  sleep 0.3

  if ! sudo -n true 2>/dev/null; then
    probe_json=$(probe_usb_cameras)
    first_ready=$(camera_probe_field "$probe_json" ready | head -n 1 || true)
    if [[ -n $first_ready ]]; then
      camera_status="ready $first_ready"
    else
      camera_status="unavailable no-sudo"
    fi
    printf 'Camera: %s\n' "$camera_status"
    return
  fi

  # Stage 1: Device-level USB reset (usbreset + driver unbind/bind + authorized 0->1)
  local had_usb=false
  while IFS= read -r bus_dev; do
    [[ -n $bus_dev && -e $bus_dev ]] || continue
    had_usb=true
    if command -v usbreset >/dev/null 2>&1; then
      timeout -k 1 4 sudo -n usbreset "$bus_dev" >/dev/null 2>&1 || true
    fi
  done < <(camera_probe_field "$probe_json" usbBusDev)

  while IFS= read -r dev_name; do
    [[ -n $dev_name && -e "/sys/bus/usb/drivers/usb/$dev_name" ]] || continue
    had_usb=true
    printf '%s' "$dev_name" | sudo -n tee /sys/bus/usb/drivers/usb/unbind >/dev/null 2>&1 || true
    sleep 0.5
    printf '%s' "$dev_name" | sudo -n tee /sys/bus/usb/drivers/usb/bind >/dev/null 2>&1 || true
  done < <(camera_probe_field "$probe_json" usbDevNames)

  while IFS= read -r usb_dev; do
    [[ -n $usb_dev && -e "$usb_dev/authorized" ]] || continue
    had_usb=true
    printf '0' | sudo -n tee "$usb_dev/authorized" >/dev/null 2>&1 || true
    sleep 0.7
    printf '1' | sudo -n tee "$usb_dev/authorized" >/dev/null 2>&1 || true
  done < <(camera_probe_field "$probe_json" usbDevices)

  if [[ $had_usb == true ]] && wait_for_ready_usb_camera 9; then
    camera_status="healed $last_ready_camera"
    printf 'Camera: %s\n' "$camera_status"
    return
  fi

  # Stage 2: Reload kernel uvcvideo driver + udev add trigger
  sudo -n modprobe -r uvcvideo >/dev/null 2>&1 || true
  sleep 0.5
  sudo -n modprobe uvcvideo >/dev/null 2>&1 || true
  sudo -n udevadm trigger --subsystem-match=usb --action=add >/dev/null 2>&1 || true
  if wait_for_ready_usb_camera 8; then
    camera_status="healed $last_ready_camera"
    printf 'Camera: %s\n' "$camera_status"
    return
  fi

  # Compute strictly safe USB hubs & host controllers (ZERO network interfaces, ZERO block drives!)
  targets_json=$(find_safe_usb_reset_targets)

  # Stage 3: Hardware 5V VBUS USB port power-cycle (true unplug/replug equivalent!).
  # Uses sysfs port `disable` / USBDEVFS_CONTROL across ALL safe sibling hubs simultaneously
  # (handles Pi 4B/Pi 5 ganged VBUS switches without needing uhubctl!), then waits up to 26s
  # (embedded DSP/HDMI USB cameras take 15-21s to cold-boot) plus a 4s post-boot settle!
  pc_count=$(power_cycle_safe_usb_hubs "$targets_json" | tail -n 1 || printf '0')
  if [[ ${pc_count:-0} =~ ^[1-9][0-9]*$ ]] && wait_for_ready_usb_camera 52 0.5 4; then
    camera_status="healed $last_ready_camera"
    printf 'Camera: %s\n' "$camera_status"
    return
  fi

  if command -v uhubctl >/dev/null 2>&1; then
    while IFS=$'\t' read -r hub port; do
      [[ -n ${hub:-} ]] || continue
      if [[ -n ${port:-} ]]; then
        timeout -k 2 8 sudo -n uhubctl -a cycle -d 2 -l "$hub" -p "$port" >/dev/null 2>&1 || true
      else
        timeout -k 2 8 sudo -n uhubctl -a cycle -d 2 -l "$hub" >/dev/null 2>&1 || true
      fi
    done < <(python3 - "$targets_json" <<'PY' 2>/dev/null || true
import json, sys
for item in (json.loads(sys.argv[1]).get("uhubctlTargets") or []):
    print(f"{item.get('hub', '')}\t{item.get('port', '')}")
PY
    )
    if wait_for_ready_usb_camera 44 0.5 4; then
      camera_status="healed $last_ready_camera"
      printf 'Camera: %s\n' "$camera_status"
      return
    fi
  fi

  # Stage 4: Safe parent/root USB hub re-authorization (toggle all safe hubs together for speed)
  local safe_hub_list=()
  while IFS= read -r hub; do
    [[ -n $hub && -e "$hub/authorized" ]] || continue
    safe_hub_list+=("$hub")
  done < <(python3 - "$targets_json" <<'PY' 2>/dev/null || true
import json, sys
for item in (json.loads(sys.argv[1]).get("safeHubs") or []):
    print(item)
PY
  )
  if (( ${#safe_hub_list[@]} )); then
    for hub in "${safe_hub_list[@]}"; do
      printf '0' | sudo -n tee "$hub/authorized" >/dev/null 2>&1 || true
    done
    sleep 1.0
    for hub in "${safe_hub_list[@]}"; do
      printf '1' | sudo -n tee "$hub/authorized" >/dev/null 2>&1 || true
    done
    if wait_for_ready_usb_camera 10; then
      camera_status="healed $last_ready_camera"
      printf 'Camera: %s\n' "$camera_status"
      return
    fi
  fi

  # Stage 5: Safe USB host controller hardware reset (xhci unbind -> PCI FLR if PCI -> bind).
  # Re-initializes the Pi USB controller hardware like a reboot without touching LAN/Wi-Fi/SD/HDMI!
  while IFS=$'\t' read -r ctrl_driver ctrl_dev; do
    [[ -n ${ctrl_driver:-} && -n ${ctrl_dev:-} && -e "$ctrl_driver/unbind" && -e "$ctrl_driver/bind" ]] || continue
    printf '%s' "$ctrl_dev" | sudo -n tee "$ctrl_driver/unbind" >/dev/null 2>&1 || true
    sleep 0.5
    if [[ -e "/sys/bus/pci/devices/$ctrl_dev/reset" ]]; then
      printf '1' | sudo -n tee "/sys/bus/pci/devices/$ctrl_dev/reset" >/dev/null 2>&1 || true
    fi
    sleep 1.2
    printf '%s' "$ctrl_dev" | sudo -n tee "$ctrl_driver/bind" >/dev/null 2>&1 || true
    sudo -n modprobe uvcvideo >/dev/null 2>&1 || true
    if wait_for_ready_usb_camera 14; then
      camera_status="healed $last_ready_camera"
      printf 'Camera: %s\n' "$camera_status"
      return
    fi
  done < <(python3 - "$targets_json" <<'PY' 2>/dev/null || true
import json, sys
for item in (json.loads(sys.argv[1]).get("safeControllers") or []):
    print(f"{item.get('driver', '')}\t{item.get('dev', '')}")
PY
  )

  diag_token=$(collect_camera_diag_token "$targets_json" "$pc_count" | tail -n 1 || printf 'no-usb-camera')
  camera_status="unavailable ${diag_token:-no-usb-camera}"
  printf 'Camera: %s\n' "$camera_status"
}

self_update_paired_launcher() {
  [[ -z ${TT_BEAMER_SELF_UPDATED:-} ]] || return 0
  [[ $0 == "$HOME/.ssh/tt-beamer-output.sh" && -w "$HOME/.ssh" ]] || return 0
  local tmp
  tmp=$(mktemp "$HOME/.ssh/.tt-beamer-update.XXXXXX" 2>/dev/null) || return 0
  if curl -fsS --connect-timeout 2 --max-time 4 "$origin/scripts/setup-pi-output.sh" 2>/dev/null \
      | tr -d '\r' > "$tmp" \
      && [[ -s $tmp ]] \
      && head -n 1 "$tmp" | grep -q '^#!/usr/bin/env bash$' \
      && grep -q '^# TT-BEAMER-PI-LAUNCHER-V' "$tmp" \
      && bash -n "$tmp" 2>/dev/null \
      && ! cmp -s "$tmp" "$0"; then
    chmod 700 "$tmp" 2>/dev/null || true
    mv -f -- "$tmp" "$0"
    TT_BEAMER_SELF_UPDATED=1 exec bash "$0" "$@"
  fi
  rm -f -- "$tmp" 2>/dev/null || true
}

if [[ ${1:-} == --paired && $# -eq 1 ]]; then
  read -r action remote_origin remote_token extra <<< "${SSH_ORIGINAL_COMMAND:-}"
  [[ -n $remote_origin && -z $extra ]] || fail "Invalid paired launch request."
  case "$action" in
    tt-beamer-output) set -- --remote "$remote_origin" "$remote_token" ;;
    tt-beamer-output-refresh) set -- --refresh "$remote_origin" "$remote_token" ;;
    tt-beamer-output-repair-audio|tt-beamer-output-reset-hdmi) set -- --repair-audio "$remote_origin" "$remote_token" ;;
    tt-beamer-output-recover-audio) set -- --recover-audio "$remote_origin" "$remote_token" ;;
    tt-beamer-output-heal-camera) set -- --heal-camera "$remote_origin" "$remote_token" ;;
    tt-beamer-output-recover-camera) set -- --recover-camera "$remote_origin" "$remote_token" ;;
    tt-beamer-output-restart) set -- --restart "$remote_origin" "$remote_token" ;;
    *) fail "Invalid paired launch request." ;;
  esac
fi

refresh=false
repair=false
recover=false
heal_camera=false
recover_camera=false
if [[ ${1:-} == --start && $# -eq 1 ]]; then
  [[ -r $saved_origin_file ]] || fail "Set up this Pi from Pi output in the TT-Beamer dashboard first."
  origin=$(<"$saved_origin_file")
  mode=kiosk
elif [[ ${1:-} == --restart && ( $# -eq 2 || $# -eq 3 ) ]]; then
  origin=${2%/}
  mode=restart
elif [[ ( ${1:-} == --remote || ${1:-} == --refresh || ${1:-} == --repair-audio || ${1:-} == --recover-audio || ${1:-} == --heal-camera || ${1:-} == --recover-camera ) && ( $# -eq 2 || $# -eq 3 ) ]]; then
  case $1 in
    --refresh) refresh=true ;;
    --repair-audio) refresh=true; repair=true ;;
    --recover-audio) refresh=true; repair=true; recover=true ;;
    --heal-camera) refresh=true; heal_camera=true ;;
    --recover-camera) refresh=true; heal_camera=true; recover_camera=true ;;
  esac
  origin=${2%/}
  token=${3:-}
  [[ -z $token || $token =~ ^[0-9a-f]{32}$ ]] || fail "The camera pairing code is invalid."
  mode=remote
elif [[ $# -eq 2 ]]; then
  origin=${1%/}
  token=$2
  [[ $token =~ ^[0-9a-f]{32}$ ]] || fail "Use a fresh setup command from the TT-Beamer dashboard."
  mode=setup
else
  fail "Open Pi output on the TT-Beamer PC and copy the manual setup command."
fi

[[ $origin =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || fail "Use the TT-Beamer server address from the dashboard."
if [[ $mode == restart ]]; then
  [[ $(uname -s) == Linux ]] ||
    fail "This SSH connection does not point to a Linux output host."
  printf 'Host: %s\n' "$(hostname -s)"
  if sudo -n true 2>/dev/null; then
    nohup sh -c 'sleep 3; sync; sudo -n systemctl reboot || sudo -n reboot' </dev/null >/dev/null 2>&1 &
    printf 'Restart: scheduled\n'
    exit 0
  elif command -v systemctl >/dev/null; then
    nohup sh -c 'sleep 3; sync; systemctl reboot' </dev/null >/dev/null 2>&1 &
    printf 'Restart: scheduled\n'
    exit 0
  else
    fail "This user does not have permission to reboot automatically."
  fi
fi
if [[ $mode == remote ]]; then
  [[ $(uname -s) == Linux ]] ||
    fail "This SSH connection does not point to a Linux output host."
  self_update_paired_launcher "$@"
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
  use_pi_desktop
  curl -fsS --connect-timeout 3 --max-time 5 "$origin/api/camera/status" >/dev/null ||
    fail "The Linux output host could not reach TT-Beamer on the server PC. Check the network and firewall."
fi
[[ -n ${DISPLAY:-}${WAYLAND_DISPLAY:-} ]] || fail "Run this command in a terminal on the Linux desktop."
browser=$(command -v chromium || command -v chromium-browser || command -v google-chrome || command -v google-chrome-stable) || fail "Install Chromium or Google Chrome and run this command again."

# Only the dedicated projector profile is used. Leave other browser windows alone.
profile_pid=
profile_command=
if [[ -L $profile_dir/SingletonLock ]]; then
  lock=$(readlink "$profile_dir/SingletonLock")
  pid=${lock##*-}
  if [[ $pid =~ ^[0-9]+$ ]]; then
    profile_command=$(ps -p "$pid" -o args= || true)
    if [[ $profile_command == *"--user-data-dir=$profile_dir"* ]]; then
      profile_pid=$pid
    fi
  fi
fi

browser_args=(
  "--user-data-dir=$profile_dir"
  --password-store=basic
  --no-first-run
  --no-default-browser-check
  --disable-features=WebRtcPipeWireCamera
  --autoplay-policy=no-user-gesture-required
  --test-type
)
if [[ -n ${WAYLAND_DISPLAY:-} ]]; then
  browser_args+=(--ozone-platform=wayland)
else
  browser_args+=(--ozone-platform=x11)
fi
if [[ $origin == http://* ]]; then
  browser_args+=("--unsafely-treat-insecure-origin-as-secure=$origin")
fi

pair_camera() {
  if ! curl -fsS --connect-timeout 4 --max-time 10 -H 'Content-Type: application/json' \
      --data "{\"token\":\"$token\"}" "$origin/api/camera/pair"; then
    fail "Pairing failed. Check that both devices are on the same network and get a new setup command."
  fi
}

if [[ $mode == remote ]]; then
  if [[ $recover == true && ( -z $profile_pid || $profile_command != *"--kiosk "*"$origin/output/"* ) ]]; then
    fail "The paired TT-Beamer output window is no longer open."
  fi
  enable_hdmi
  disable_wifi_power_save
  if [[ $recover == true ]]; then
    prepare_hdmi_audio
    if [[ -n $audio_sink ]] && grep -Fxq -- "$profile_pid $audio_sink" "$audio_binding_file" 2>/dev/null; then
      printf 'Repair: ready\n'
      exit 0
    fi
  fi
  if [[ $repair == false ]]; then prepare_hdmi_audio; fi
  printf 'Host: %s\n' "$(hostname -s)"
  if [[ -n $token ]]; then pair_camera; fi

  camera_streaming=false
  if server_camera_is_streaming; then camera_streaming=true; fi
  if [[ $recover_camera == true && $camera_streaming == true ]]; then
    disable_camera_usb_autosuspend
    printf 'Camera: ready streaming\n'
    exit 0
  fi

  if [[ $refresh == false && $heal_camera == false && $camera_streaming == true && -z $token && -n $profile_pid &&
    $profile_command == *"--kiosk "*"$origin/output/"* &&
    $profile_command == *"--password-store=basic"* && $profile_command == *"--autoplay-policy=no-user-gesture-required"* ]] &&
    { [[ -z $audio_sink ]] || grep -Fxq -- "$profile_pid $audio_sink" "$audio_binding_file" 2>/dev/null; } &&
    v4l2_uploader_active_or_fallback &&
    camera_permission check; then
    disable_camera_usb_autosuspend
    printf 'Camera: ready streaming\n'
    exit 0
  fi

  had_running_browser=false
  stop_v4l2_uploader
  if [[ -n $profile_pid ]]; then
    had_running_browser=true
    kill -TERM "$profile_pid" || fail "Could not close the previous TT-Beamer output window."
    previous_alive() {
      local state
      state=$(ps -p "$profile_pid" -o stat= || true)
      [[ -n $state && $state != Z* ]]
    }
    for attempt in {1..45}; do
      previous_alive || break
      sleep 0.2
    done
    previous_alive && fail "Close the previous TT-Beamer output window and retry."
  fi
  if [[ $repair == true ]]; then
    repair_hdmi_audio
    prepare_hdmi_audio
  fi
  # Self-heal USB camera on connect/refresh/repair:
  # If camera was NOT streaming while Chromium was already open (wedged USB / stale V4L2) or explicit
  # camera heal was requested, force a soft USB reset + uvcvideo recovery before relaunching Chromium!
  force_camera_reset=false
  if [[ $heal_camera == true ]] || [[ $camera_streaming == false && $had_running_browser == true ]]; then
    force_camera_reset=true
  fi
  heal_usb_camera "$force_camera_reset"
  camera_permission allow || fail "Could not grant the TT-Beamer site camera access in its Chromium profile."
  mkdir -p "$data_dir"
  sync_v4l2_uploader
  start_v4l2_uploader
  nohup "$browser" "${browser_args[@]}" \
    --kiosk "$origin/output/" </dev/null >"$data_dir/browser.log" 2>&1 &
  browser_pid=$!
  printf '%s\n' "$browser_pid" > "$browser_pid_file"
  sleep 1
  kill -0 "$browser_pid" 2>/dev/null || fail "Browser did not stay open on the Linux desktop."
  printf '%s %s\n' "$browser_pid" "$audio_sink" > "$audio_binding_file"
  exit 0
fi

[[ -z $profile_pid ]] || fail "TT-Beamer Output is already open. Close its window to run setup again."
enable_hdmi
disable_wifi_power_save
prepare_hdmi_audio
if [[ $mode == kiosk ]]; then
  stop_v4l2_uploader
  heal_usb_camera false >/dev/null 2>&1 || true
  sync_v4l2_uploader
  start_v4l2_uploader "$$"
  exec "$browser" "${browser_args[@]}" --kiosk "$origin/output/"
fi

command -v curl >/dev/null || fail "Install curl on this Linux host and run this command again."
pair_camera

mkdir -p "$data_dir" "${XDG_DATA_HOME:-$HOME/.local/share}/applications"
if [[ ! $0 -ef $launcher ]]; then
  install -m 700 -- "$0" "$launcher"
fi
printf '%s\n' "$origin" > "$saved_origin_file"

# Double quotes in Desktop Entry Exec keep a home directory with spaces intact.
desktop_launcher=${launcher//%/%%}
desktop_launcher=${desktop_launcher//\\/\\\\\\\\}
desktop_launcher=${desktop_launcher//\"/\\\\\"}
desktop_launcher=${desktop_launcher//\$/\\\\\$}
desktop_launcher=${desktop_launcher//\`/\\\\\`}
printf '%s\n' '[Desktop Entry]' 'Type=Application' 'Name=TT-Beamer Output' \
  "Exec=\"$desktop_launcher\" --start" 'Terminal=false' 'Categories=AudioVideo;' \
  > "${XDG_DATA_HOME:-$HOME/.local/share}/applications/tt-beamer-output.desktop"

printf '%s\n' 'In Chromium, choose “Allow while visiting the site” for the board camera.'
printf '%s\n' 'The browser will switch to fullscreen when TT-Beamer receives the first image.'
"$browser" "${browser_args[@]}" --new-window "$origin/output/" &
browser_pid=$!
stop_setup_browser() {
  kill -TERM "$browser_pid" 2>/dev/null || true
  wait "$browser_pid" 2>/dev/null || true
}
trap 'stop_setup_browser; exit 130' INT TERM

while kill -0 "$browser_pid" 2>/dev/null; do
  if curl -fsS --connect-timeout 2 --max-time 3 "$origin/api/camera/status" 2>/dev/null |
      grep -q '"status"[[:space:]]*:[[:space:]]*"streaming"'; then
    # Allow Chromium to save the permission in this profile before reopening it.
    sleep 2
    stop_setup_browser
    sync_v4l2_uploader
    start_v4l2_uploader "$$"
    exec "$browser" "${browser_args[@]}" --kiosk "$origin/output/"
  fi
  sleep 2
done

wait "$browser_pid" || true
printf '%s\n' 'To run camera setup again, get a fresh setup command from the dashboard.'
