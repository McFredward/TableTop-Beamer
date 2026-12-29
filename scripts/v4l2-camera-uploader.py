#!/usr/bin/env python3
"""
Zero-decode V4L2 MJPG direct board-camera uploader for Linux / Raspberry Pi.

Reads hardware-compressed MJPG frames directly from a USB UVC camera via V4L2
mmap and uploads them straight to TableTop Beamer's /api/camera/frame endpoint
with persistent HTTP keep-alive — zero MJPG software decode, zero GPU blit or
glReadPixels readback, and zero JPEG re-encoding (~0.3-0.5% CPU on Pi 5).

If no USB camera supports native MJPG capture, exits with code 3 without
claiming native mode so the /output/ browser seamlessly falls back to
getUserMedia().
"""

import argparse
import ctypes
import errno
import fcntl
import glob
import http.client
import json
import mmap
import os
import select
import signal
import ssl
import struct
import sys
import time
import urllib.parse

# ── Bandwidth pacing (matches output-camera.js) ────────────────────────────
CLASSIC_JPEG_BYTES_PER_MS = 750.0   # ~6 Mbit/s ceiling for 4K classic boards
LIVE_JPEG_BYTES_PER_MS = 3500.0     # ~28 Mbit/s headroom so native 1080p@10fps & 720p@15-20fps MJPG never alias down
MAX_UPLOAD_FPS = 30
MIN_VALID_JPEG_BYTES = 1000
MAX_VALID_JPEG_BYTES = 7_900_000
FROZEN_FRAME_COUNT = 15
FROZEN_WINDOW_SEC = 20.0
SELECT_STALL_TIMEOUT_SEC = 5.0
FIRST_FRAME_TIMEOUT_SEC = 2.5
MODE_SWITCH_SETTLE_SEC = 0.30
INTERNAL_V4L2_HINTS = (
    "bcm2835",
    "pispbe",
    "rp1-cfe",
    "rpi-hevc",
    "hevc-dec",
    "unicam",
    "fe00b840",
    "v4l2loopback",
)

# Standard ISO/IEC 10918-1 Annex K.3 MJPEG Huffman table (420 bytes: FF C4 + 01 A2 + 4 tables).
# Injected before SOS (FF DA) only when a UVC camera omits DHT from raw MJPG frames.
STANDARD_MJPEG_DHT = bytes([
    0xFF, 0xC4, 0x01, 0xA2,
    # DC luminance (table 0)
    0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B,
    # DC chrominance (table 1)
    0x01, 0x00, 0x03, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B,
    # AC luminance (table 0x10)
    0x10, 0x00, 0x02, 0x01, 0x03, 0x03, 0x02, 0x04, 0x03, 0x05, 0x05, 0x04, 0x04, 0x00, 0x00, 0x01, 0x7D,
    0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
    0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xA1, 0x08, 0x23, 0x42, 0xB1, 0xC1, 0x15, 0x52, 0xD1, 0xF0,
    0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0A, 0x16, 0x17, 0x18, 0x19, 0x1A, 0x25, 0x26, 0x27, 0x28,
    0x29, 0x2A, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3A, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
    0x4A, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5A, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
    0x6A, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7A, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
    0x8A, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9A, 0xA2, 0xA3, 0xA4, 0xA5, 0xA6, 0xA7,
    0xA8, 0xA9, 0xAA, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6, 0xB7, 0xB8, 0xB9, 0xBA, 0xC2, 0xC3, 0xC4, 0xC5,
    0xC6, 0xC7, 0xC8, 0xC9, 0xCA, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8, 0xD9, 0xDA, 0xE1, 0xE2,
    0xE3, 0xE4, 0xE5, 0xE6, 0xE7, 0xE8, 0xE9, 0xEA, 0xF1, 0xF2, 0xF3, 0xF4, 0xF5, 0xF6, 0xF7, 0xF8,
    0xF9, 0xFA,
    # AC chrominance (table 0x11)
    0x11, 0x00, 0x02, 0x01, 0x02, 0x04, 0x04, 0x03, 0x04, 0x07, 0x05, 0x04, 0x04, 0x00, 0x01, 0x02, 0x77,
    0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
    0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xA1, 0xB1, 0xC1, 0x09, 0x23, 0x33, 0x52, 0xF0,
    0x15, 0x62, 0x72, 0xD1, 0x0A, 0x16, 0x24, 0x34, 0xE1, 0x25, 0xF1, 0x17, 0x18, 0x19, 0x1A, 0x26,
    0x27, 0x28, 0x29, 0x2A, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3A, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
    0x49, 0x4A, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5A, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
    0x69, 0x6A, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7A, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
    0x88, 0x89, 0x8A, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9A, 0xA2, 0xA3, 0xA4, 0xA5,
    0xA6, 0xA7, 0xA8, 0xA9, 0xAA, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6, 0xB7, 0xB8, 0xB9, 0xBA, 0xC2, 0xC3,
    0xC4, 0xC5, 0xC6, 0xC7, 0xC8, 0xC9, 0xCA, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8, 0xD9, 0xDA,
    0xE2, 0xE3, 0xE4, 0xE5, 0xE6, 0xE7, 0xE8, 0xE9, 0xEA, 0xF2, 0xF3, 0xF4, 0xF5, 0xF6, 0xF7, 0xF8,
    0xF9, 0xFA,
])

# ── Pure JPEG helpers (unit-tested directly) ───────────────────────────────


def trim_jpeg_eoi(raw: bytes):
    """Verify SOI (FF D8) and trim any trailing padding after the final EOI (FF D9)."""
    if not raw or len(raw) < 16 or raw[:2] != b"\xff\xd8":
        return None
    if raw[-2:] == b"\xff\xd9":
        return raw
    eoi = raw.rfind(b"\xff\xd9")
    if eoi < 2:
        return None
    return raw[: eoi + 2]


def ensure_jpeg_dht(jpeg: bytes):
    """Ensure a valid MJPG frame contains a Huffman table (DHT FF C4) before SOS (FF DA)."""
    if not jpeg or len(jpeg) < 16 or jpeg[:2] != b"\xff\xd8":
        return None
    pos = 2
    length = len(jpeg)
    has_dht = False
    while pos + 2 <= length:
        if jpeg[pos] != 0xFF:
            return None
        while pos < length and jpeg[pos] == 0xFF:
            pos += 1
        if pos >= length:
            return None
        marker = jpeg[pos]
        pos += 1
        if marker == 0xDA:  # SOS
            if has_dht:
                return jpeg
            sos_start = pos - 2
            return jpeg[:sos_start] + STANDARD_MJPEG_DHT + jpeg[sos_start:]
        if marker == 0xD9:  # EOI before SOS -> malformed
            return None
        if marker in (0x01, 0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8):
            continue
        if pos + 2 > length:
            return None
        seg_len = (jpeg[pos] << 8) | jpeg[pos + 1]
        if seg_len < 2 or pos + seg_len > length:
            return None
        if marker == 0xC4:
            has_dht = True
        pos += seg_len
    return None


def sanitize_mjpg_frame(raw: bytes):
    trimmed = trim_jpeg_eoi(raw)
    if trimmed is None or len(trimmed) < MIN_VALID_JPEG_BYTES or len(trimmed) > MAX_VALID_JPEG_BYTES:
        return None
    return ensure_jpeg_dht(trimmed)


def fingerprint_jpeg(data: bytes) -> str:
    """Fast 64-point sampled FNV-1a fingerprint matching output-camera-encode.worker.js."""
    ln = len(data)
    if not ln:
        return "0"
    h1 = 2166136261
    h2 = ln & 0xFFFFFFFF
    step = max(1, ln // 64)
    for i in range(0, ln, step):
        h1 = ((h1 ^ data[i]) * 16777619) & 0xFFFFFFFF
        h2 = ((h2 ^ data[ln - 1 - i]) * 16777619) & 0xFFFFFFFF
    return f"{ln}:{h1:x}:{h2:x}"


def choose_mjpg_mode(modes, high_res: bool, target_fps: int = 2):
    """
    Pick the optimal (width, height, fps) from supported discrete MJPG modes.
    modes: list of (width, height, [fps_list]) tuples.
    - high_res=True: prefer 3840x2160 (or largest <= 3840x2160) at lowest fps >= 5
      (minimizes USB 3.0 bandwidth and kernel ring drain rate — e.g. 5/15/30 instead of 60).
    - high_res=False: prefer 1920x1080 (or 1280x720 when target_fps >= 12) at lowest fps >= target_fps.
    """
    valid = [
        (int(w), int(h), sorted(set(float(f) for f in fps_list if f > 0)))
        for (w, h, fps_list) in (modes or [])
        if int(w) > 0 and int(h) > 0 and int(w) <= 4096 and int(h) <= 4096 and int(w) * int(h) <= 3840 * 2160
    ]
    if not valid:
        return (3840, 2160, 30) if high_res else (1920, 1080, 30)

    if high_res:
        preferred = sorted(valid, key=lambda m: (m[0] == 3840 and m[1] == 2160, m[0] * m[1]), reverse=True)
        w, h, fps_list = preferred[0]
        if not fps_list:
            return (w, h, 30)
        low_enough = [f for f in fps_list if f >= 4.5]
        chosen_fps = low_enough[0] if low_enough else fps_list[-1]
        return (w, h, int(round(chosen_fps)))

    desired_w, desired_h = (1280, 720) if target_fps >= 12 else (1920, 1080)
    # Exact match first, otherwise smallest mode >= desired, otherwise largest mode <= 1920x1080, else smallest available
    exact = [m for m in valid if m[0] == desired_w and m[1] == desired_h]
    if exact:
        w, h, fps_list = exact[0]
    else:
        hd_pool = [m for m in valid if m[0] <= 1920 and m[1] <= 1080]
        if hd_pool:
            w, h, fps_list = sorted(hd_pool, key=lambda m: abs(m[0] * m[1] - desired_w * desired_h))[0]
        else:
            w, h, fps_list = sorted(valid, key=lambda m: m[0] * m[1])[0]
    if not fps_list:
        return (w, h, 30)
    min_fps = max(10.0, float(min(MAX_UPLOAD_FPS, max(1, target_fps))))
    ok = [f for f in fps_list if f >= min_fps]
    chosen_fps = ok[0] if ok else fps_list[-1]
    return (w, h, int(round(chosen_fps)))


# ── Linux V4L2 ABI definitions (aarch64 / x86_64 / armv7l) ─────────────────
V4L2_BUF_TYPE_VIDEO_CAPTURE = 1
V4L2_MEMORY_MMAP = 1
V4L2_CAP_VIDEO_CAPTURE = 0x00000001
V4L2_CAP_META_CAPTURE = 0x00800000
V4L2_CAP_DEVICE_CAPS = 0x80000000
V4L2_PIX_FMT_MJPEG = int.from_bytes(b"MJPG", "little")
V4L2_FRMSIZE_TYPE_DISCRETE = 1
V4L2_FRMIVAL_TYPE_DISCRETE = 1


def _ioc(direction, typ, nr, size):
    return (direction << 30) | (size << 16) | (ord(typ) << 8) | nr


def _ior(typ, nr, size):
    return _ioc(2, typ, nr, size)


def _iow(typ, nr, size):
    return _ioc(1, typ, nr, size)


def _iowr(typ, nr, size):
    return _ioc(3, typ, nr, size)


class v4l2_fmtdesc(ctypes.Structure):
    _fields_ = [
        ("index", ctypes.c_uint32),
        ("type", ctypes.c_uint32),
        ("flags", ctypes.c_uint32),
        ("description", ctypes.c_ubyte * 32),
        ("pixelformat", ctypes.c_uint32),
        ("mbus_code", ctypes.c_uint32),
        ("reserved", ctypes.c_uint32 * 3),
    ]


class v4l2_frmsize_discrete(ctypes.Structure):
    _fields_ = [("width", ctypes.c_uint32), ("height", ctypes.c_uint32)]


class v4l2_frmsize_stepwise(ctypes.Structure):
    _fields_ = [
        ("min_width", ctypes.c_uint32),
        ("max_width", ctypes.c_uint32),
        ("step_width", ctypes.c_uint32),
        ("min_height", ctypes.c_uint32),
        ("max_height", ctypes.c_uint32),
        ("step_height", ctypes.c_uint32),
    ]


class v4l2_frmsize_u(ctypes.Union):
    _fields_ = [("discrete", v4l2_frmsize_discrete), ("stepwise", v4l2_frmsize_stepwise)]


class v4l2_frmsizeenum(ctypes.Structure):
    _fields_ = [
        ("index", ctypes.c_uint32),
        ("pixel_format", ctypes.c_uint32),
        ("type", ctypes.c_uint32),
        ("u", v4l2_frmsize_u),
        ("reserved", ctypes.c_uint32 * 2),
    ]


class v4l2_fract(ctypes.Structure):
    _fields_ = [("numerator", ctypes.c_uint32), ("denominator", ctypes.c_uint32)]


class v4l2_frmival_stepwise(ctypes.Structure):
    _fields_ = [("min", v4l2_fract), ("max", v4l2_fract), ("step", v4l2_fract)]


class v4l2_frmival_u(ctypes.Union):
    _fields_ = [("discrete", v4l2_fract), ("stepwise", v4l2_frmival_stepwise)]


class v4l2_frmivalenum(ctypes.Structure):
    _fields_ = [
        ("index", ctypes.c_uint32),
        ("pixel_format", ctypes.c_uint32),
        ("width", ctypes.c_uint32),
        ("height", ctypes.c_uint32),
        ("type", ctypes.c_uint32),
        ("u", v4l2_frmival_u),
        ("reserved", ctypes.c_uint32 * 2),
    ]


class v4l2_pix_format(ctypes.Structure):
    _fields_ = [
        ("width", ctypes.c_uint32),
        ("height", ctypes.c_uint32),
        ("pixelformat", ctypes.c_uint32),
        ("field", ctypes.c_uint32),
        ("bytesperline", ctypes.c_uint32),
        ("sizeimage", ctypes.c_uint32),
        ("colorspace", ctypes.c_uint32),
        ("priv", ctypes.c_uint32),
        ("flags", ctypes.c_uint32),
        ("enc", ctypes.c_uint32),
        ("quantization", ctypes.c_uint32),
        ("xfer_func", ctypes.c_uint32),
    ]


class v4l2_format_fmt(ctypes.Union):
    # Include c_void_p so alignment matches kernel struct v4l2_format (208 bytes on 64-bit, 204 on 32-bit).
    _fields_ = [("pix", v4l2_pix_format), ("_align", ctypes.c_void_p), ("raw_data", ctypes.c_ubyte * 200)]


class v4l2_format(ctypes.Structure):
    _fields_ = [("type", ctypes.c_uint32), ("fmt", v4l2_format_fmt)]


class v4l2_captureparm(ctypes.Structure):
    _fields_ = [
        ("capability", ctypes.c_uint32),
        ("capturemode", ctypes.c_uint32),
        ("timeperframe", v4l2_fract),
        ("extendedmode", ctypes.c_uint32),
        ("readbuffers", ctypes.c_uint32),
        ("reserved", ctypes.c_uint32 * 4),
    ]


class v4l2_streamparm_parm(ctypes.Union):
    _fields_ = [("capture", v4l2_captureparm), ("raw_data", ctypes.c_ubyte * 200)]


class v4l2_streamparm(ctypes.Structure):
    _fields_ = [("type", ctypes.c_uint32), ("parm", v4l2_streamparm_parm)]


class v4l2_requestbuffers(ctypes.Structure):
    _fields_ = [
        ("count", ctypes.c_uint32),
        ("type", ctypes.c_uint32),
        ("memory", ctypes.c_uint32),
        ("capabilities", ctypes.c_uint32),
        ("flags", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 3),
    ]


class timeval(ctypes.Structure):
    _fields_ = [("tv_sec", ctypes.c_long), ("tv_usec", ctypes.c_long)]


class v4l2_timecode(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_uint32),
        ("flags", ctypes.c_uint32),
        ("frames", ctypes.c_uint8),
        ("seconds", ctypes.c_uint8),
        ("minutes", ctypes.c_uint8),
        ("hours", ctypes.c_uint8),
        ("userbits", ctypes.c_uint8 * 4),
    ]


class v4l2_buffer_m(ctypes.Union):
    _fields_ = [
        ("offset", ctypes.c_uint32),
        ("userptr", ctypes.c_ulong),
        ("planes", ctypes.c_void_p),
        ("fd", ctypes.c_int32),
    ]


class v4l2_buffer(ctypes.Structure):
    _fields_ = [
        ("index", ctypes.c_uint32),
        ("type", ctypes.c_uint32),
        ("bytesused", ctypes.c_uint32),
        ("flags", ctypes.c_uint32),
        ("field", ctypes.c_uint32),
        ("timestamp", timeval),
        ("timecode", v4l2_timecode),
        ("sequence", ctypes.c_uint32),
        ("memory", ctypes.c_uint32),
        ("m", v4l2_buffer_m),
        ("length", ctypes.c_uint32),
        ("reserved2", ctypes.c_uint32),
        ("request_fd", ctypes.c_int32),
    ]


VIDIOC_QUERYCAP = 0x80685600
VIDIOC_ENUM_FMT = _iowr("V", 2, ctypes.sizeof(v4l2_fmtdesc))
VIDIOC_S_FMT = _iowr("V", 5, ctypes.sizeof(v4l2_format))
VIDIOC_REQBUFS = _iowr("V", 8, ctypes.sizeof(v4l2_requestbuffers))
VIDIOC_QUERYBUF = _iowr("V", 9, ctypes.sizeof(v4l2_buffer))
VIDIOC_QBUF = _iowr("V", 15, ctypes.sizeof(v4l2_buffer))
VIDIOC_DQBUF = _iowr("V", 17, ctypes.sizeof(v4l2_buffer))
VIDIOC_STREAMON = _iow("V", 18, ctypes.sizeof(ctypes.c_int))
VIDIOC_STREAMOFF = _iow("V", 19, ctypes.sizeof(ctypes.c_int))
VIDIOC_S_PARM = _iowr("V", 22, ctypes.sizeof(v4l2_streamparm))
VIDIOC_ENUM_FRAMESIZES = _iowr("V", 74, ctypes.sizeof(v4l2_frmsizeenum))
VIDIOC_ENUM_FRAMEINTERVALS = _iowr("V", 75, ctypes.sizeof(v4l2_frmivalenum))


def enum_mjpg_modes(fd: int):
    has_mjpg = False
    idx = 0
    while idx < 64:
        desc = v4l2_fmtdesc(index=idx, type=V4L2_BUF_TYPE_VIDEO_CAPTURE)
        try:
            fcntl.ioctl(fd, VIDIOC_ENUM_FMT, desc)
        except OSError:
            break
        if desc.pixelformat == V4L2_PIX_FMT_MJPEG:
            has_mjpg = True
            break
        idx += 1
    if not has_mjpg:
        return []

    modes = []
    sidx = 0
    while sidx < 64:
        fs = v4l2_frmsizeenum(index=sidx, pixel_format=V4L2_PIX_FMT_MJPEG)
        try:
            fcntl.ioctl(fd, VIDIOC_ENUM_FRAMESIZES, fs)
        except OSError:
            break
        if fs.type == V4L2_FRMSIZE_TYPE_DISCRETE:
            w, h = int(fs.u.discrete.width), int(fs.u.discrete.height)
            fps_list = []
            fidx = 0
            while fidx < 32:
                fi = v4l2_frmivalenum(index=fidx, pixel_format=V4L2_PIX_FMT_MJPEG, width=w, height=h)
                try:
                    fcntl.ioctl(fd, VIDIOC_ENUM_FRAMEINTERVALS, fi)
                except OSError:
                    break
                if fi.type == V4L2_FRMIVAL_TYPE_DISCRETE and fi.u.discrete.numerator > 0:
                    fps_list.append(fi.u.discrete.denominator / fi.u.discrete.numerator)
                fidx += 1
            modes.append((w, h, fps_list))
        sidx += 1
    return modes


def discover_usb_mjpg_camera(explicit_device: str = ""):
    """Find a physical USB V4L2 capture node supporting native MJPG."""
    candidates = []
    if explicit_device and explicit_device != "auto":
        candidates.append(explicit_device)
    else:
        nodes = sorted(
            glob.glob("/sys/class/video4linux/video*"),
            key=lambda p: int(p.rsplit("video", 1)[1]) if p.rsplit("video", 1)[1].isdigit() else 9999,
        )
        for sys_node in nodes:
            name = os.path.basename(sys_node)
            dev_path = f"/dev/{name}"
            real = os.path.realpath(os.path.join(sys_node, "device")) if os.path.exists(os.path.join(sys_node, "device")) else ""
            low = real.lower()
            if "/usb" not in low or any(h in low for h in INTERNAL_V4L2_HINTS):
                continue
            try:
                idx_txt = open(os.path.join(sys_node, "index")).read().strip()
                if idx_txt and idx_txt != "0":
                    continue
            except OSError:
                pass
            candidates.append(dev_path)

    for dev_path in candidates:
        try:
            fd = os.open(dev_path, os.O_RDWR | os.O_NONBLOCK)
        except OSError:
            continue
        try:
            cap = bytearray(104)
            fcntl.ioctl(fd, VIDIOC_QUERYCAP, cap)
            caps, dev_caps = struct.unpack_from("<II", cap, 84)
            eff = dev_caps if (caps & V4L2_CAP_DEVICE_CAPS) else caps
            if not (eff & V4L2_CAP_VIDEO_CAPTURE) or (eff & V4L2_CAP_META_CAPTURE):
                continue
            modes = enum_mjpg_modes(fd)
            if modes:
                return dev_path, modes
        except OSError:
            pass
        finally:
            os.close(fd)
    return None, []


class ServerClient:
    """Persistent HTTP keep-alive client for /api/camera/* endpoints."""

    def __init__(self, origin: str):
        self.origin = origin.rstrip("/")
        parsed = urllib.parse.urlparse(self.origin)
        self.scheme = parsed.scheme or "http"
        self.host = parsed.hostname or "127.0.0.1"
        self.port = parsed.port or (443 if self.scheme == "https" else 80)
        self.conn = None

    def close(self):
        if self.conn is not None:
            try:
                self.conn.close()
            except Exception:
                pass
            self.conn = None

    def _connect(self, timeout: float = 10.0):
        if self.conn is None:
            if self.scheme == "https":
                self.conn = http.client.HTTPSConnection(
                    self.host, self.port, timeout=timeout, context=ssl.create_default_context()
                )
            else:
                self.conn = http.client.HTTPConnection(self.host, self.port, timeout=timeout)
        else:
            if self.conn.sock is not None:
                self.conn.sock.settimeout(timeout)
        return self.conn

    def request(self, method: str, path: str, body: bytes = None, content_type: str = None, timeout: float = 10.0):
        headers = {
            "Origin": self.origin,
            "X-Camera-Uploader": "native",
            "Connection": "keep-alive",
        }
        if content_type:
            headers["Content-Type"] = content_type
        if body is not None:
            headers["Content-Length"] = str(len(body))
        for attempt in range(2):
            try:
                conn = self._connect(timeout=timeout)
                conn.request(method, path, body=body, headers=headers)
                resp = conn.getresponse()
                data = resp.read()
                hdrs = {k.lower(): v for k, v in resp.getheaders()}
                return resp.status, hdrs, data
            except (http.client.HTTPException, OSError):
                self.close()
                if attempt == 1:
                    raise

    def fetch_config(self):
        status, _, data = self.request("GET", "/api/camera/output-config", timeout=4.0)
        if status == 200:
            return json.loads(data.decode("utf-8"))
        return None

    def post_status(self, payload: dict, timeout: float = 3.0):
        body = json.dumps(payload).encode("utf-8")
        try:
            return self.request("POST", "/api/camera/output-status", body=body, content_type="application/json", timeout=timeout)
        except Exception:
            return 0, {}, b""

    def post_frame(self, jpeg: bytes):
        return self.request("POST", "/api/camera/frame", body=jpeg, content_type="image/jpeg", timeout=12.0)


class V4L2Stream:
    def __init__(self, dev_path: str, width: int, height: int, fps: int):
        self.dev_path = dev_path
        self.width = width
        self.height = height
        self.fps = fps
        self.fd = -1
        self.bufs = []
        self.streaming = False

    def open(self):
        self.fd = os.open(self.dev_path, os.O_RDWR | os.O_NONBLOCK)
        try:
            fmt = v4l2_format()
            fmt.type = V4L2_BUF_TYPE_VIDEO_CAPTURE
            fmt.fmt.pix.width = self.width
            fmt.fmt.pix.height = self.height
            fmt.fmt.pix.pixelformat = V4L2_PIX_FMT_MJPEG
            fcntl.ioctl(self.fd, VIDIOC_S_FMT, fmt)
            if fmt.fmt.pix.pixelformat != V4L2_PIX_FMT_MJPEG:
                raise RuntimeError("V4L2 driver refused MJPG pixelformat")
            self.width = int(fmt.fmt.pix.width)
            self.height = int(fmt.fmt.pix.height)

            if self.fps > 0:
                parm = v4l2_streamparm()
                parm.type = V4L2_BUF_TYPE_VIDEO_CAPTURE
                parm.parm.capture.timeperframe.numerator = 1
                parm.parm.capture.timeperframe.denominator = int(self.fps)
                try:
                    fcntl.ioctl(self.fd, VIDIOC_S_PARM, parm)
                except OSError:
                    pass

            req = v4l2_requestbuffers(count=4, type=V4L2_BUF_TYPE_VIDEO_CAPTURE, memory=V4L2_MEMORY_MMAP)
            fcntl.ioctl(self.fd, VIDIOC_REQBUFS, req)
            if req.count < 2:
                raise RuntimeError("V4L2 REQBUFS allocated fewer than 2 buffers")

            for i in range(req.count):
                b = v4l2_buffer(index=i, type=V4L2_BUF_TYPE_VIDEO_CAPTURE, memory=V4L2_MEMORY_MMAP)
                fcntl.ioctl(self.fd, VIDIOC_QUERYBUF, b)
                mm = mmap.mmap(self.fd, b.length, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE, offset=b.m.offset)
                self.bufs.append((b.length, mm))
                fcntl.ioctl(self.fd, VIDIOC_QBUF, b)

            t_on = ctypes.c_int(V4L2_BUF_TYPE_VIDEO_CAPTURE)
            fcntl.ioctl(self.fd, VIDIOC_STREAMON, t_on)
            self.streaming = True
        except Exception:
            self.close()
            raise

    def read_frame(self, want_copy_fn, timeout: float = 1.0):
        r, _, _ = select.select([self.fd], [], [], timeout)
        if not r:
            return False, None, 0.0
        b = v4l2_buffer(type=V4L2_BUF_TYPE_VIDEO_CAPTURE, memory=V4L2_MEMORY_MMAP)
        try:
            fcntl.ioctl(self.fd, VIDIOC_DQBUF, b)
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EINTR):
                return False, None, 0.0
            raise
        frame_at = time.monotonic()
        raw = None
        try:
            want = want_copy_fn(frame_at) if callable(want_copy_fn) else bool(want_copy_fn)
            if want and b.bytesused >= MIN_VALID_JPEG_BYTES:
                raw = bytes(self.bufs[b.index][1][: b.bytesused])
        finally:
            # Always re-queue immediately BEFORE any network I/O so UVC ring never stalls!
            fcntl.ioctl(self.fd, VIDIOC_QBUF, b)
        return True, raw, frame_at

    def close(self):
        if self.fd >= 0:
            if self.streaming:
                try:
                    t_off = ctypes.c_int(V4L2_BUF_TYPE_VIDEO_CAPTURE)
                    fcntl.ioctl(self.fd, VIDIOC_STREAMOFF, t_off)
                except OSError:
                    pass
                self.streaming = False
            for _, mm in self.bufs:
                try:
                    mm.close()
                except Exception:
                    pass
            self.bufs = []
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = -1


def pid_alive(pid: int) -> bool:
    if pid <= 1:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def write_state_file(path: str, value: str):
    if not path:
        return
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(value + "\n")
        os.replace(tmp, path)
    except OSError:
        pass


def open_stream_with_yield(
    dev_path: str,
    width: int,
    height: int,
    fps: int,
    client,
    claimed_native: bool,
    should_stop=lambda: False,
    stream_cls=V4L2Stream,
    sleep_fn=time.sleep,
    yield_retries: int = 12,
    yield_interval: float = 0.3,
):
    """
    Open the V4L2 MJPG stream. If /dev/video* returns EBUSY (e.g. Chromium's
    /output/ browser fallback currently holds the camera), signal nativeActive=True
    to the server so /output/ releases the device cleanly, then retry briefly.
    If the device stays busy after all retries, release nativeActive=False so
    browser fallback is never stranded.
    """
    stream = stream_cls(dev_path, width, height, fps)
    try:
        stream.open()
        return stream, claimed_native
    except OSError as first_exc:
        if getattr(first_exc, "errno", 0) != errno.EBUSY:
            raise
        print(
            f"[v4l2-uploader] {dev_path} busy (EBUSY) — signaling /output/ browser to yield camera.",
            flush=True,
        )
        st_code, _, _ = client.post_status({"nativeActive": True, "detail": ""})
        if st_code != 204:
            raise
        last_exc = first_exc
        for _ in range(max(1, int(yield_retries))):
            if should_stop():
                break
            sleep_fn(yield_interval)
            if should_stop():
                break
            retry_stream = stream_cls(dev_path, width, height, fps)
            try:
                retry_stream.open()
                return retry_stream, True
            except OSError as retry_exc:
                last_exc = retry_exc
                if getattr(retry_exc, "errno", 0) != errno.EBUSY:
                    client.post_status({"nativeActive": False})
                    raise
            except Exception:
                client.post_status({"nativeActive": False})
                raise
        client.post_status({"nativeActive": False})
        raise last_exc


def main():
    parser = argparse.ArgumentParser(description="Zero-decode V4L2 MJPG direct camera uploader for TT-Beamer")
    parser.add_argument("--origin", required=True, help="TT-Beamer server origin, e.g. http://192.168.0.16:4173")
    parser.add_argument("--device", default="auto", help="V4L2 device path or auto")
    parser.add_argument("--browser-pid", type=int, default=0, help="Exit cleanly when this browser PID exits")
    parser.add_argument("--browser-pid-file", default="", help="Path to file containing browser PID to watch")
    parser.add_argument("--pid-file", default="", help="Path to write our own PID")
    parser.add_argument("--ready-file", default="", help="Path to signal 'ready' or 'fallback'")
    args = parser.parse_args()

    stop = False

    def handle_sig(_signum, _frame):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)

    if args.pid_file:
        write_state_file(args.pid_file, str(os.getpid()))

    client = ServerClient(args.origin)
    browser_pid = args.browser_pid
    started_at = time.monotonic()
    last_pid_check = 0.0

    def browser_still_running() -> bool:
        nonlocal browser_pid, last_pid_check
        now = time.monotonic()
        if now - last_pid_check < 1.0:
            return True
        last_pid_check = now
        if not browser_pid and args.browser_pid_file:
            try:
                raw = open(args.browser_pid_file, "r", encoding="utf-8").read().strip()
                if raw.isdigit():
                    browser_pid = int(raw)
            except OSError:
                # Allow up to 20s for setup-pi-output.sh to launch Chromium and record its PID.
                return (now - started_at) < 20.0
        if browser_pid > 0:
            return pid_alive(browser_pid)
        return True

    # 1. Probe USB MJPG camera BEFORE claiming native mode (retry briefly on transient EBUSY
    #    while a previous browser's VideoCaptureService finishes releasing /dev/video0).
    dev_path, modes = None, []
    for probe_try in range(6):
        dev_path, modes = discover_usb_mjpg_camera(args.device)
        if dev_path:
            break
        if probe_try < 5:
            time.sleep(0.25)
    if not dev_path:
        print("[v4l2-uploader] No MJPG USB camera found — falling back to browser capture.", flush=True)
        write_state_file(args.ready_file, "fallback")
        if args.pid_file:
            try:
                os.unlink(args.pid_file)
            except OSError:
                pass
        sys.exit(3)

    # 2. Fetch initial server camera config (highRes + targetFps + enabled).
    target_fps = 2
    high_res = True
    try:
        cfg = client.fetch_config()
        if cfg and isinstance(cfg, dict):
            if cfg.get("enabled") is False and not cfg.get("nativeActive"):
                print("[v4l2-uploader] Camera upload not enabled for this host yet; waiting.", flush=True)
            if isinstance(cfg.get("fps"), (int, float)) and 1 <= cfg["fps"] <= MAX_UPLOAD_FPS:
                target_fps = int(round(cfg["fps"]))
            if isinstance(cfg.get("highRes"), bool):
                high_res = cfg["highRes"]
    except Exception as exc:
        print(f"[v4l2-uploader] Initial config fetch failed ({exc}); starting with 4K defaults.", flush=True)

    claimed_native = False
    consecutive_hw_failures = 0
    retry_delay = 1.5

    try:
        while not stop and browser_still_running():
            if not dev_path:
                dev_path, modes = discover_usb_mjpg_camera(args.device)
                if not dev_path:
                    consecutive_hw_failures += 1
                    client.post_status({
                        "detail": "No USB board camera detected (retrying automatically…).",
                        "errorName": "NotFoundError",
                        "videoInputCount": 0,
                        "consecutiveFailures": consecutive_hw_failures,
                        "healRequested": consecutive_hw_failures >= 2,
                    })
                    time.sleep(min(6.0, retry_delay))
                    retry_delay = min(6.0, retry_delay * 1.4)
                    continue

            req_w, req_h, req_fps = choose_mjpg_mode(modes, high_res=high_res, target_fps=target_fps)
            try:
                stream, claimed_native = open_stream_with_yield(
                    dev_path,
                    req_w,
                    req_h,
                    req_fps,
                    client,
                    claimed_native,
                    should_stop=lambda: stop or not browser_still_running(),
                )
            except Exception as exc:
                consecutive_hw_failures += 1
                print(f"[v4l2-uploader] Failed to open {dev_path} ({exc})", flush=True)
                err_name = "NotReadableError" if getattr(exc, "errno", 0) == errno.EBUSY else "CameraOpenError"
                client.post_status({
                    "detail": f"Board camera open failed ({exc})",
                    "errorName": err_name,
                    "consecutiveFailures": consecutive_hw_failures,
                    "healRequested": consecutive_hw_failures >= 2,
                })
                dev_path = None
                time.sleep(min(6.0, retry_delay))
                retry_delay = min(6.0, retry_delay * 1.4)
                continue

            print(
                f"[v4l2-uploader] Streaming {dev_path} native MJPG {stream.width}x{stream.height} "
                f"(cam_fps={req_fps}, highRes={high_res}, targetFps={target_fps})",
                flush=True,
            )
            if not claimed_native:
                st_code, _, _ = client.post_status({"nativeActive": True, "detail": ""})
                if st_code == 204:
                    claimed_native = True
                    write_state_file(args.ready_file, "ready")
                elif st_code == 403:
                    write_state_file(args.ready_file, "ready")
                else:
                    write_state_file(args.ready_file, "ready")
            else:
                write_state_file(args.ready_file, "ready")

            opened_high_res = high_res
            next_upload_at = 0.0
            opened_at = time.monotonic()
            last_frame_at = opened_at
            got_any_frame = False
            stall_count = 0
            last_fp = None
            identical_count = 0
            identical_since = 0.0
            disabled_403 = False
            mode_switched = False

            try:
                while not stop and browser_still_running():
                    got_frame, raw, frame_at = stream.read_frame(
                        want_copy_fn=lambda t: t >= next_upload_at,
                        timeout=0.5,
                    )

                    if not got_frame:
                        now = time.monotonic()
                        if not got_any_frame and (now - opened_at) >= FIRST_FRAME_TIMEOUT_SEC:
                            raise RuntimeError(
                                f"V4L2 produced no initial frame within {FIRST_FRAME_TIMEOUT_SEC:.1f}s after mode switch"
                            )
                        if now - last_frame_at >= SELECT_STALL_TIMEOUT_SEC:
                            stall_count += 1
                            last_frame_at = now
                            if stall_count >= 3:
                                raise RuntimeError("V4L2 capture timed out repeatedly")
                        continue

                    got_any_frame = True
                    last_frame_at = frame_at
                    stall_count = 0
                    if raw is None:
                        continue

                    jpeg = sanitize_mjpg_frame(raw)
                    if jpeg is None:
                        continue

                    try:
                        status, hdrs, _ = client.post_frame(jpeg)
                    except Exception as exc:
                        # Network stall: keep V4L2 ring healthy, retry gently!
                        print(f"[v4l2-uploader] Upload slowed ({exc}); retrying.", flush=True)
                        next_upload_at = time.monotonic() + 1.0
                        continue

                    if status == 403:
                        # Output device switched away (e.g. "This PC") or unpaired: release camera cleanly!
                        print("[v4l2-uploader] Server returned 403 — releasing camera until re-enabled.", flush=True)
                        disabled_403 = True
                        break

                    if status == 204:
                        consecutive_hw_failures = 0
                        retry_delay = 1.5
                        raw_fps = hdrs.get("x-camera-target-fps")
                        if raw_fps is not None:
                            try:
                                parsed_fps = int(round(float(raw_fps)))
                                if 1 <= parsed_fps <= MAX_UPLOAD_FPS:
                                    target_fps = parsed_fps
                            except ValueError:
                                pass
                        raw_hr = hdrs.get("x-camera-high-res")
                        if raw_hr is not None:
                            high_res = raw_hr == "1"

                        server_frozen = hdrs.get("x-camera-frozen") == "1"
                        fp = fingerprint_jpeg(jpeg)
                        if fp == last_fp:
                            identical_count += 1
                        else:
                            last_fp = fp
                            identical_count = 1
                            identical_since = time.monotonic()
                        frozen_locally = (
                            identical_count >= FROZEN_FRAME_COUNT
                            and (time.monotonic() - identical_since) >= FROZEN_WINDOW_SEC
                        )
                        if server_frozen or frozen_locally:
                            consecutive_hw_failures += 1
                            client.post_status({
                                "detail": "Board camera image frozen (identical frames repeated) — restarting capture",
                                "errorName": "CameraFrozenError",
                                "consecutiveFailures": consecutive_hw_failures,
                                "healRequested": consecutive_hw_failures >= 2,
                            })
                            raise RuntimeError("Camera image frozen")

                        # Mode switch between 4K classic board, 1080p (5-10 fps) & 720p (15-20 fps) live-track modes
                        want_w, want_h, want_fps = choose_mjpg_mode(modes, high_res=high_res, target_fps=target_fps)
                        if high_res != opened_high_res or (want_w, want_h, want_fps) != (req_w, req_h, req_fps):
                            print(
                                f"[v4l2-uploader] Switching mode {req_w}x{req_h}@{req_fps} (highRes={opened_high_res}) "
                                f"-> {want_w}x{want_h}@{want_fps} (highRes={high_res}, targetFps={target_fps})",
                                flush=True,
                            )
                            mode_switched = True
                            break

                        period_sec = 1.0 / max(1, min(MAX_UPLOAD_FPS, target_fps))
                        bytes_per_ms = (
                            CLASSIC_JPEG_BYTES_PER_MS if (high_res or target_fps <= 3) else LIVE_JPEG_BYTES_PER_MS
                        )
                        bw_delay_sec = (len(jpeg) / bytes_per_ms) / 1000.0
                        delay_sec = max(period_sec, bw_delay_sec)
                        # Place the next-upload gate at the midpoint between V4L2 frame (k-1) and k
                        # so discrete camera cadences (e.g. 30fps -> 10/15fps) never alias down to half rate.
                        half_cam_period = 0.5 / max(1, req_fps)
                        margin_sec = min(half_cam_period, 0.45 * period_sec)
                        next_upload_at = frame_at + max(0.0, delay_sec - margin_sec)
                    else:
                        next_upload_at = time.monotonic() + 1.0
            except Exception as exc:
                print(f"[v4l2-uploader] Stream interrupted ({exc}); reopening camera.", flush=True)
                dev_path = None
            finally:
                stream.close()

            if disabled_403:
                while not stop and browser_still_running():
                    time.sleep(4.0)
                    try:
                        cfg = client.fetch_config()
                        if cfg and cfg.get("enabled"):
                            if isinstance(cfg.get("fps"), (int, float)):
                                target_fps = max(1, min(MAX_UPLOAD_FPS, int(round(cfg["fps"]))))
                            if isinstance(cfg.get("highRes"), bool):
                                high_res = cfg["highRes"]
                            claimed_native = False
                            break
                    except Exception:
                        pass
            elif not stop and dev_path is None:
                time.sleep(0.4)
            elif not stop and mode_switched:
                # Let USB UVC bridge finish DMA teardown before reopening in the new resolution
                time.sleep(MODE_SWITCH_SETTLE_SEC)
    finally:
        if claimed_native:
            client.post_status({"nativeActive": False}, timeout=1.5)
        client.close()
        if args.pid_file:
            try:
                if open(args.pid_file).read().strip() == str(os.getpid()):
                    os.unlink(args.pid_file)
            except OSError:
                pass


if __name__ == "__main__":
    main()
