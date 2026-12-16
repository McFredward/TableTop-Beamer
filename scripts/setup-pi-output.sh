#!/usr/bin/env bash
# Set up or open the dedicated TT-Beamer browser on Raspberry Pi OS.
set -euo pipefail

data_dir="${XDG_DATA_HOME:-$HOME/.local/share}/tt-beamer-output"
profile_dir="${XDG_CONFIG_HOME:-$HOME/.config}/chromium-tt-beamer-output"
saved_origin_file="$data_dir/server"
audio_binding_file="$data_dir/audio-route"
launcher="$data_dir/setup-pi-output.sh"

fail() {
  printf 'TT-Beamer: %s\n' "$*" >&2
  exit 1
}

use_pi_desktop() {
  local session type
  while read -r session; do
    type=$(loginctl show-session "$session" -p Type --value)
    [[ $(loginctl show-session "$session" -p Active --value) == yes ]] || continue
    case $type in
      x11)
        DISPLAY=$(loginctl show-session "$session" -p Display --value)
        [[ -n $DISPLAY ]] || continue
        export DISPLAY XAUTHORITY="$HOME/.Xauthority"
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
  done < <(loginctl list-sessions --no-legend | awk -v uid="$(id -u)" '$2 == uid && $4 != "" {print $1}')
  fail "Sign in to the Pi desktop with the same user name and try again."
}

enable_hdmi() {
  local info
  hdmi_display=
  if [[ -n ${WAYLAND_DISPLAY:-} ]]; then
    info=$(wlr-randr) || fail "Could not read the Pi’s Wayland display settings."
    hdmi_display=$(awk '/^HDMI-[A0-9-]+ / && !found {print $1; found=1}' <<<"$info")
    if [[ -n $hdmi_display ]]; then
      wlr-randr --output "$hdmi_display" --on --preferred || fail "Could not enable HDMI on the Pi."
    fi
  else
    info=$(xrandr --query) || fail "Could not read the Pi’s X11 display settings."
    hdmi_display=$(awk '$1 ~ /^HDMI-([A-Z]-)?[0-9]+$/ && $2 == "connected" {
      if (!first) first = $1
      if ($3 == "primary") primary = $1
      if ($0 ~ /[0-9]+x[0-9]+\+[0-9]+\+[0-9]+/ && !active) active = $1
    } END {print (primary ? primary : active ? active : first)}' <<<"$info")
    if [[ -n $hdmi_display ]]; then
      xrandr --output "$hdmi_display" --auto --primary || fail "Could not enable HDMI on the Pi."
      xset s reset 2>/dev/null || true
    fi
  fi
  printf 'Display: %s\n' "${hdmi_display:-none}"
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
    printf 'Audio: no-display\n'
    return
  fi
  port=${BASH_REMATCH[2]}
  card="vc4hdmi$((port - 1))"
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
  timeout -k 1 4 python3 - <<'PY' 2>/dev/null || printf '{"ready":[],"busy":[],"wedged":[],"usbDevices":[],"usbBusDev":[]}\n'
import errno
import fcntl
import glob
import json
import os
import struct

VIDIOC_QUERYCAP = 0x80685600
V4L2_CAP_VIDEO_CAPTURE = 0x00000001
V4L2_CAP_DEVICE_CAPS = 0x80000000
V4L2_CAP_META_CAPTURE = 0x00800000
INTERNAL_HINTS = ("bcm2835", "pispbe", "rp1-cfe", "rpi-hevc", "hevc-dec", "unicam", "fe00b840")

ready, busy, wedged = [], [], []
usb_devices, usb_bus_dev = [], []

def is_net_usb_device(usb_root):
    for iface in glob.glob(os.path.join(usb_root, "*:*")):
        if os.path.isdir(os.path.join(iface, "net")):
            return True
        cls_path = os.path.join(iface, "bInterfaceClass")
        try:
            cls = open(cls_path).read().strip().lower()
            if cls in ("02", "e0"):
                return True
        except OSError:
            pass
    return False

for iface in sorted(glob.glob("/sys/bus/usb/devices/*:*")):
    try:
        cls = open(os.path.join(iface, "bInterfaceClass")).read().strip().lower()
    except OSError:
        continue
    if cls != "0e":
        continue
    usb_root = os.path.dirname(os.path.realpath(iface))
    if not os.path.isfile(os.path.join(usb_root, "authorized")) or is_net_usb_device(usb_root):
        continue
    if usb_root not in usb_devices:
        usb_devices.append(usb_root)
        try:
            bus = int(open(os.path.join(usb_root, "busnum")).read().strip())
            dev = int(open(os.path.join(usb_root, "devnum")).read().strip())
            usb_bus_dev.append(f"/dev/bus/usb/{bus:03d}/{dev:03d}")
        except (OSError, ValueError):
            pass

for sys_node in sorted(glob.glob("/sys/class/video4linux/video*"), key=lambda p: int(p.rsplit("video", 1)[1]) if p.rsplit("video", 1)[1].isdigit() else 9999):
    name = os.path.basename(sys_node)
    dev_path = f"/dev/{name}"
    real = os.path.realpath(os.path.join(sys_node, "device")) if os.path.exists(os.path.join(sys_node, "device")) else ""
    low = real.lower()
    if "/usb" not in low or any(h in low for h in INTERNAL_HINTS):
        continue
    try:
        idx = open(os.path.join(sys_node, "index")).read().strip()
        if idx and idx != "0":
            continue
    except OSError:
        pass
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

print(json.dumps({"ready": ready, "busy": busy, "wedged": wedged, "usbDevices": usb_devices, "usbBusDev": usb_bus_dev}))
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
  local probe_json=${1:-} usb_dev
  [[ -n $probe_json ]] || probe_json=$(probe_usb_cameras)
  while IFS= read -r usb_dev; do
    [[ -n $usb_dev && -e "$usb_dev/power/control" ]] || continue
    if [[ -w "$usb_dev/power/control" ]]; then
      printf 'on' > "$usb_dev/power/control" 2>/dev/null || true
    elif sudo -n true 2>/dev/null; then
      printf 'on' | sudo -n tee "$usb_dev/power/control" >/dev/null 2>&1 || true
    fi
  done < <(camera_probe_field "$probe_json" usbDevices)
}

release_stale_camera_holders() {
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

heal_usb_camera() {
  local force_reset=${1:-false}
  local probe_json first_ready first_busy first_wedged usb_dev bus_dev attempt healed=false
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

  if sudo -n true 2>/dev/null; then
    local had_usb=false
    while IFS= read -r bus_dev; do
      [[ -n $bus_dev && -e $bus_dev ]] || continue
      had_usb=true
      if command -v usbreset >/dev/null 2>&1; then
        timeout -k 1 4 sudo -n usbreset "$bus_dev" >/dev/null 2>&1 || true
      fi
    done < <(camera_probe_field "$probe_json" usbBusDev)

    while IFS= read -r usb_dev; do
      [[ -n $usb_dev && -e "$usb_dev/authorized" ]] || continue
      had_usb=true
      printf '0' | sudo -n tee "$usb_dev/authorized" >/dev/null 2>&1 || true
      sleep 0.6
      printf '1' | sudo -n tee "$usb_dev/authorized" >/dev/null 2>&1 || true
      healed=true
    done < <(camera_probe_field "$probe_json" usbDevices)

    if [[ $had_usb == true ]]; then
      for attempt in {1..10}; do
        sleep 0.35
        probe_json=$(probe_usb_cameras)
        first_ready=$(camera_probe_field "$probe_json" ready | head -n 1 || true)
        if [[ -n $first_ready ]]; then
          disable_camera_usb_autosuspend "$probe_json"
          camera_status="healed $first_ready"
          printf 'Camera: %s\n' "$camera_status"
          return
        fi
      done
    fi

    # Fallback: reload uvcvideo kernel driver + trigger USB udev re-probe if camera still missing/wedged
    sudo -n modprobe -r uvcvideo >/dev/null 2>&1 || true
    sleep 0.5
    sudo -n modprobe uvcvideo >/dev/null 2>&1 || true
    sudo -n udevadm trigger --subsystem-match=usb --action=change >/dev/null 2>&1 || true
    sudo -n udevadm settle --timeout=3 >/dev/null 2>&1 || true
    healed=true
    for attempt in {1..10}; do
      sleep 0.35
      probe_json=$(probe_usb_cameras)
      first_ready=$(camera_probe_field "$probe_json" ready | head -n 1 || true)
      if [[ -n $first_ready ]]; then
        disable_camera_usb_autosuspend "$probe_json"
        camera_status="healed $first_ready"
        printf 'Camera: %s\n' "$camera_status"
        return
      fi
    done
  else
    probe_json=$(probe_usb_cameras)
    first_ready=$(camera_probe_field "$probe_json" ready | head -n 1 || true)
    if [[ -n $first_ready ]]; then
      camera_status="$([[ $healed == true ]] && printf 'healed %s' "$first_ready" || printf 'ready %s' "$first_ready")"
      printf 'Camera: %s\n' "$camera_status"
      return
    fi
  fi

  camera_status="unavailable no-usb-camera"
  printf 'Camera: %s\n' "$camera_status"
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
  [[ -r /proc/device-tree/model && $(tr -d '\000' </proc/device-tree/model) == Raspberry\ Pi* ]] ||
    fail "This SSH connection does not point to a Raspberry Pi."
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
    fail "The Pi user does not have permission to reboot automatically."
  fi
fi
if [[ $mode == remote ]]; then
  [[ -r /proc/device-tree/model && $(tr -d '\000' </proc/device-tree/model) == Raspberry\ Pi* ]] ||
    fail "This SSH connection does not point to a Raspberry Pi."
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
  use_pi_desktop
  curl -fsS --connect-timeout 3 --max-time 5 "$origin/api/camera/status" >/dev/null ||
    fail "The Pi could not reach TT-Beamer on the PC. Check the network and Windows firewall."
fi
[[ -n ${DISPLAY:-}${WAYLAND_DISPLAY:-} ]] || fail "Run this command in a terminal on the Raspberry Pi desktop."
browser=$(command -v chromium || command -v chromium-browser) || fail "Install Chromium on Raspberry Pi OS and run this command again."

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
    camera_permission check; then
    disable_camera_usb_autosuspend
    printf 'Camera: ready streaming\n'
    exit 0
  fi

  had_running_browser=false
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
  nohup "$browser" "${browser_args[@]}" \
    --kiosk "$origin/output/" </dev/null >"$data_dir/browser.log" 2>&1 &
  browser_pid=$!
  sleep 1
  kill -0 "$browser_pid" 2>/dev/null || fail "Chromium did not stay open on the Pi desktop."
  printf '%s %s\n' "$browser_pid" "$audio_sink" > "$audio_binding_file"
  exit 0
fi

[[ -z $profile_pid ]] || fail "TT-Beamer Output is already open. Close its window to run setup again."
enable_hdmi
prepare_hdmi_audio
if [[ $mode == kiosk ]]; then
  heal_usb_camera false >/dev/null 2>&1 || true
  exec "$browser" "${browser_args[@]}" --kiosk "$origin/output/"
fi

command -v curl >/dev/null || fail "Install curl on Raspberry Pi OS and run this command again."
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
    exec "$browser" "${browser_args[@]}" --kiosk "$origin/output/"
  fi
  sleep 2
done

wait "$browser_pid" || true
printf '%s\n' 'To run camera setup again, get a fresh setup command from the dashboard.'
