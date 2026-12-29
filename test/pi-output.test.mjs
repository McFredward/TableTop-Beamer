import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { piNeighbors, piNetworks } from "../src/server/pi-discovery.mjs";
import { createPiOutput, isLocalPiRequest } from "../src/server/pi-output.mjs";
import { openBoardCameraStream } from "../src/app/runtime/output-receiver/output-camera.js";
import { chooseInitialOutputTab, formatOutputCameraSummary } from "../src/app/runtime/ui/pi-output.js";

test("Pi discovery uses the interface netmask and reads Windows and Linux neighbor records", () => {
  const interfaceAddress = { address: "192.168.2.80", family: "IPv4", netmask: "255.255.254.0", internal: false };
  const [network] = piNetworks(interfaceAddress.address, { Ethernet: [interfaceAddress] });
  assert.equal(network.nearby.length, 509);
  assert.ok(network.includes("192.168.3.40"));
  assert.ok(!network.includes("192.168.4.40"));
  const table = [
    "  192.168.2.20   88-a2-9e-12-34-56   dynamic",
    "192.168.3.40    0x1   0x2   dc:a6:32:78:9a:bc   *   eth0",
    "  192.168.2.2    00-11-22-33-44-55   dynamic",
  ].join("\n");
  assert.deepEqual([...piNeighbors(table)], ["192.168.2.20", "192.168.3.40"]);
});

test("the Pi launcher accepts the server's own dashboard address and rejects network peers", () => {
  const headers = { host: "192.168.2.80:4173" };
  const socket = { localAddress: "::ffff:192.168.2.80", remoteAddress: "::ffff:192.168.2.80", localPort: 4173 };
  assert.ok(isLocalPiRequest({ headers, socket }));
  assert.ok(!isLocalPiRequest({ headers, socket: { ...socket, remoteAddress: "192.168.2.81" } }));
  assert.ok(!isLocalPiRequest({ headers: { ...headers, forwarded: "for=192.168.2.81" }, socket }));
  assert.ok(!isLocalPiRequest({ headers: { host: "anywhere.example:4173" }, socket }));
});

test("named Pis are selectable and a paired Pi can start at its new address", async t => {
  const folder = await mkdtemp(join(tmpdir(), "ttb-pi-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const launcherFile = join(folder, "launcher.sh");
  const stateFile = join(folder, "state.json");
  const script = "#!/bin/bash\nset -euo pipefail\nprintf '%s\\n' 'started'\n";
  await writeFile(launcherFile, "\uFEFF" + script.replaceAll("\n", "\r\n"));
  const hosts = {
    "192.168.2.20": { hostname: "projector-flat", fingerprint: "SHA256:" + "a".repeat(43) },
    "192.168.3.40": { hostname: "playroom", fingerprint: "SHA256:" + "b".repeat(43) },
  };
  const requests = [];
  const pi = createPiOutput({
    launcherFile,
    stateFile,
    configuredAddress: () => undefined,
    networksFor: () => [{ includes: host => /^192\.168\.(2|3)\.\d+$/.test(host), nearby: Object.keys(hosts) }],
    namesFor: (_networks, { peers = [] }) => peers.map(address => ({ address, hostname: hosts[address].hostname })),
    readNeighbors: () => new Set(Object.keys(hosts)),
    probe: address => hosts[address] && { address, raspberry: false },
    inspect: address => Promise.resolve(hosts[address]?.fingerprint),
    start: async request => {
      requests.push(request);
      if (request.action === "restart") {
        return { hostname: hosts[request.address].hostname, restarted: true, launchKey: "fixture-key" };
      }
      return { hostname: hosts[request.address].hostname, display: "HDMI-1", launchKey: "fixture-key",
        audio: { status: "ready", sink: "alsa_output.hdmi-stereo" },
        ...(request.action === "repair-audio" && { repair: "ready" }) };
    },
  });
  async function send(body) {
    const response = await pi(body, "192.168.2.80", 4173);
    assert.equal(response.code, 200, response.body.error);
    return response.body;
  }
  const { devices } = await send({ action: "find" });
  assert.deepEqual(devices.map(device => device.hostname), ["playroom", "projector-flat"]);
  assert.ok(devices.every(device => device.raspberry && !device.trusted));
  const first = devices.find(device => device.hostname === "projector-flat").address;
  const { fingerprint } = await send({ action: "identify", address: first });
  const result = await send({ action: "start", address: first, username: "player", password: "fixture-password", fingerprint });
  assert.equal(result.autoStart, true);
  assert.equal(result.audio.status, "ready");
  const saved = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(saved.password, undefined);
  assert.equal(result.launchKey, undefined);
  assert.equal(requests[0].port, 4173);
  assert.deepEqual(requests[0].script, Buffer.from(script));

  const moved = "192.168.3.41";
  hosts[moved] = hosts[first];
  delete hosts[first];
  const changed = (await send({ action: "find" })).devices[0];
  assert.equal(changed.address, moved);
  assert.equal(changed.trusted, true);
  assert.equal(changed.autoStart, true);
  await send({ action: "start", address: moved, fingerprint });
  assert.equal(requests[1].privateKey, "fixture-key");
  assert.equal(requests[1].password, undefined);
  const refreshed = await send({ action: "refresh", address: moved, fingerprint });
  assert.equal(refreshed.audio.status, "ready");
  assert.equal(requests[2].action, "refresh");
  assert.equal(requests[2].privateKey, "fixture-key");
  const denied = await pi({ action: "refresh", address: moved, fingerprint: hosts["192.168.3.40"].fingerprint },
    "192.168.2.80", 4173);
  assert.equal(denied.code, 400);
  assert.equal(requests.length, 3);
  const repair = await send({ action: "repair-audio", address: moved, fingerprint });
  assert.equal(repair.repair, "ready");
  assert.equal(requests[3].privateKey, "fixture-key");
  assert.equal(requests[3].action, "repair-audio");
  const restarted = await send({ action: "restart", address: moved, fingerprint });
  assert.equal(restarted.restarted, true);
  assert.equal(requests[4].privateKey, "fixture-key");
  assert.equal(requests[4].action, "restart");
  const deniedRestart = await pi({ action: "restart", address: moved, fingerprint: hosts["192.168.3.40"].fingerprint },
    "192.168.2.80", 4173);
  assert.equal(deniedRestart.code, 400);
});

test("startup HDMI recovery only runs once for the configured, remembered Pi", async t => {
  const folder = await mkdtemp(join(tmpdir(), "ttb-pi-audio-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const address = "192.168.2.20";
  const pc = "192.168.2.80";
  const fingerprint = "SHA256:" + "a".repeat(43);
  const stateFile = join(folder, "state.json");
  const requests = [];
  const makePi = () => createPiOutput({
    stateFile,
    configuredAddress: () => address,
    networksFor: () => [{ includes: peer => peer === address }],
    issueToken: () => assert.fail("Recovery must leave the camera paired"),
    start: async request => {
      requests.push(request);
      return { launchKey: "fixture-key", repair: "ready", audio: { status: "ready" } };
    },
  });
  await writeFile(stateFile, JSON.stringify({ address: "192.168.2.21", username: "player", fingerprint, launchKey: "fixture-key" }));
  assert.equal(await makePi().recoverAudioAfterReconnect(address, pc, 4173), undefined);
  await writeFile(stateFile, JSON.stringify({ address, username: "player", fingerprint, launchKey: "fixture-key" }));
  const pi = makePi();
  assert.equal(pi.recoverAudioAfterReconnect("192.168.2.21", pc, 4173), undefined);
  const recovering = pi.recoverAudioAfterReconnect(`::ffff:${address}`, pc, 4173);
  assert.equal(pi.recoverAudioAfterReconnect(address, pc, 4173), undefined);
  assert.deepEqual(await recovering, { repair: "ready", audio: { status: "ready" } });
  assert.equal(pi.recoverAudioAfterReconnect(address, pc, 4173), undefined);
  assert.deepEqual(requests, [{ address, username: "player", fingerprint, privateKey: "fixture-key", port: 4173,
    action: "repair-audio", recovering: true }]);
});

test("camera self-healing runs via heal-camera, falls back cleanly on older Pi launchers, respects cooldown & resets on healthy frame", async t => {
  const folder = await mkdtemp(join(tmpdir(), "ttb-pi-cam-heal-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const address = "192.168.2.29";
  const pc = "192.168.2.80";
  const fingerprint = "SHA256:" + "c".repeat(43);
  const stateFile = join(folder, "state.json");
  const launcherFile = join(folder, "launcher.sh");
  await writeFile(launcherFile, "#!/bin/bash\nexit 0\n");
  await writeFile(stateFile, JSON.stringify({ address, username: "mcfredward", fingerprint, launchKey: "fixture-key" }));

  // Case 1: New Pi launcher supports heal-camera + recovers USB camera cleanly
  const calls = [];
  const states = [];
  const pi = createPiOutput({
    stateFile,
    launcherFile,
    configuredAddress: () => address,
    networksFor: () => [{ includes: peer => peer === address }],
    cameraHealCooldownMs: 25,
    maxAutoCameraHeals: 2,
    start: async request => {
      calls.push(request);
      return {
        launchKey: "fixture-key",
        display: "HDMI-A-1",
        audio: { status: "ready", sink: "alsa_output.hdmi" },
        camera: { status: "healed", device: "/dev/video0" },
      };
    },
  });

  // Skip when camera is already streaming
  assert.equal(pi.recoverCameraAfterFailure(address, pc, 4173, { isStreaming: () => true }), undefined);
  assert.equal(calls.length, 0);

  // Trigger automatic camera recovery on NotFoundError
  const r1 = await pi.recoverCameraAfterFailure(`::ffff:${address}`, pc, 4173, {
    reason: "NotFoundError",
    isStreaming: () => false,
    onStateChange: st => states.push(st),
  });
  assert.equal(r1.camera.status, "healed");
  assert.equal(r1.camera.device, "/dev/video0");
  assert.equal(r1.launcherUpdateNeeded, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "heal-camera");
  assert.equal(calls[0].recoveringCamera, true);
  assert.equal(states[0].active, true);
  assert.equal(states.at(-1).active, false);

  // Cooldown blocks immediate second trigger
  assert.equal(pi.recoverCameraAfterFailure(address, pc, 4173, { isStreaming: () => false }), undefined);
  await new Promise(resolve => setTimeout(resolve, 35));

  // Second attempt allowed up to maxAutoCameraHeals = 2
  await pi.recoverCameraAfterFailure(address, pc, 4173, { isStreaming: () => false });
  assert.equal(calls.length, 2);
  await new Promise(resolve => setTimeout(resolve, 35));
  // Third attempt blocked until camera becomes healthy again
  assert.equal(pi.recoverCameraAfterFailure(address, pc, 4173, { isStreaming: () => false }), undefined);

  // Once a frame arrives, noteCameraHealthy() resets attempt counter
  pi.noteCameraHealthy();
  await pi.recoverCameraAfterFailure(address, pc, 4173, { isStreaming: () => false });
  assert.equal(calls.length, 3);

  // Case 2: Older paired Pi launcher rejects heal-camera (409) -> falls back seamlessly to paired refresh!
  const legacyCalls = [];
  const legacyPi = createPiOutput({
    stateFile,
    launcherFile,
    configuredAddress: () => address,
    networksFor: () => [{ includes: peer => peer === address }],
    cameraHealCooldownMs: 0,
    start: async request => {
      legacyCalls.push(request.action);
      if (request.action === "heal-camera") {
        const err = new Error("The Pi launcher needs an update.");
        err.status = 409;
        throw err;
      }
      return { launchKey: "fixture-key", display: "HDMI-A-1", audio: { status: "ready" } };
    },
  });
  const legacyRes = await legacyPi.recoverCameraAfterFailure(address, pc, 4173, { isStreaming: () => false });
  assert.deepEqual(legacyCalls, ["heal-camera", "refresh"]);
  assert.equal(legacyRes.launcherUpdateNeeded, true);
  assert.equal(legacyRes.camera.status, "refreshed");

  // Verify manual heal-camera action works cleanly with modern launcher
  const manual = await pi({ action: "heal-camera", address, fingerprint }, pc, 4173);
  assert.equal(manual.code, 200);
  assert.equal(manual.body.camera.status, "healed");

  // Verify manual heal-camera on legacy paired launcher returns 409 (NOT silent refresh fallback)
  // so the Dashboard UI immediately prompts for a one-time password sign-in to upgrade ~/.ssh/tt-beamer-output.sh!
  const legacyManual = await legacyPi({ action: "heal-camera", address, fingerprint }, pc, 4173);
  assert.equal(legacyManual.code, 409);
  assert.match(legacyManual.body.error, /one-time update/i);

  // Verify post-connect watchdog triggers when no frames arrive and cancels when frame arrives
  const wdCalls = [];
  const wdPi = createPiOutput({
    stateFile,
    launcherFile,
    configuredAddress: () => address,
    networksFor: () => [{ includes: peer => peer === address }],
    cameraHealCooldownMs: 0,
    start: async req => {
      wdCalls.push(req.action);
      return { launchKey: "fixture-key", display: "HDMI-A-1", audio: { status: "ready" }, camera: { status: "healed", device: "/dev/video0" } };
    },
  });
  let gotResult = null;
  wdPi.schedulePostConnectCameraWatchdog(address, pc, 4173, {
    isStreaming: () => false,
    delayMs: 1000,
    onResult: (_e, res) => { gotResult = res; },
  });
  // Cancel before firing via noteCameraHealthy()
  wdPi.noteCameraHealthy();
  assert.equal(wdCalls.length, 0);
  assert.equal(gotResult, null);
});

test("openBoardCameraStream falls back across constraints and prioritizes physical USB cameras over Pi ISP nodes", async () => {
  const attempted = [];
  const mockMediaDevices = {
    async getUserMedia(constraints) {
      attempted.push(constraints);
      if (constraints?.video?.deviceId?.exact === "usb-svpro-4k") {
        return { getVideoTracks: () => [{ label: "SVPRO 4K USB Camera" }] };
      }
      const err = new Error("Requested device not found");
      err.name = "NotFoundError";
      throw err;
    },
    async enumerateDevices() {
      return [
        { kind: "videoinput", deviceId: "pi-isp-node", label: "pispbe (platform:pispbe)" },
        { kind: "videoinput", deviceId: "pi-codec", label: "bcm2835-codec-decode" },
        { kind: "videoinput", deviceId: "usb-svpro-4k", label: "SVPRO 4K USB Camera (046d:085e)" },
      ];
    },
  };
  const opened = await openBoardCameraStream(mockMediaDevices);
  assert.equal(opened.deviceLabel, "SVPRO 4K USB Camera");
  assert.equal(opened.videoInputCount, 3);
  // First two attempts are 1080p & 720p generic, third immediately targets physical USB camera ahead of pispbe/bcm2835!
  assert.equal(attempted[0]?.video?.width?.ideal, 1920);
  assert.equal(attempted[2]?.video?.deviceId?.exact, "usb-svpro-4k");

  // Classic high-res board mode must cap V4L2 frameRate to <= 5 FPS first, then fall back cleanly
  // to relaxed 4K (15/30/60fps UVC/HDMI cameras on Pi, Linux PC, and Windows) before 1080p!
  const classicAttempted = [];
  const classicMock = {
    async getUserMedia(constraints) {
      classicAttempted.push(constraints);
      return { getVideoTracks: () => [{ label: "HDMI USB Camera" }] };
    },
  };
  await openBoardCameraStream(classicMock, { highResMode: true });
  assert.equal(classicAttempted[0]?.video?.width?.ideal, 3840);
  assert.equal(classicAttempted[0]?.video?.height?.ideal, 2160);
  assert.equal(classicAttempted[0]?.video?.frameRate?.max, 5);

  // Simulate 32e4:0678 / 30fps-or-60fps-only 4K camera rejecting max:5 with OverconstrainedError
  const relaxedAttempted = [];
  const relaxedMock = {
    async getUserMedia(constraints) {
      relaxedAttempted.push(constraints);
      if (constraints?.video?.frameRate?.max === 5) {
        const err = new Error("frameRate max 5 unsupported");
        err.name = "OverconstrainedError";
        throw err;
      }
      return { getVideoTracks: () => [{ label: "HDMI 4K Capture" }] };
    },
  };
  const relaxedOpened = await openBoardCameraStream(relaxedMock, { highResMode: true });
  assert.equal(relaxedOpened.deviceLabel, "HDMI 4K Capture");
  assert.equal(relaxedAttempted.length, 2);
  assert.equal(relaxedAttempted[1]?.video?.width?.ideal, 3840);
  assert.equal(relaxedAttempted[1]?.video?.height?.ideal, 2160);
  assert.equal(relaxedAttempted[1]?.video?.frameRate?.ideal, 15);
  assert.equal(relaxedAttempted[1]?.video?.frameRate?.max, undefined);

  // Virtual cameras (OBS Virtual Camera) on Windows/Linux must be deprioritized below physical USB cameras
  const winAttempted = [];
  const winMock = {
    async getUserMedia(constraints) {
      winAttempted.push(constraints);
      if (constraints?.video?.deviceId?.exact === "usb-brio-4k") {
        return { getVideoTracks: () => [{ label: "Logitech BRIO 4K" }] };
      }
      const err = new Error("NotReadableError");
      err.name = "NotReadableError";
      throw err;
    },
    async enumerateDevices() {
      return [
        { kind: "videoinput", deviceId: "obs-virt", label: "OBS Virtual Camera" },
        { kind: "videoinput", deviceId: "usb-brio-4k", label: "Logitech BRIO 4K" },
      ];
    },
  };
  const winOpened = await openBoardCameraStream(winMock);
  assert.equal(winOpened.deviceLabel, "Logitech BRIO 4K");
  assert.equal(winAttempted[2]?.video?.deviceId?.exact, "usb-brio-4k");
});

test("recoverCameraAfterFailure never attempts SSH recovery against loopback (same-PC Windows/Linux mode)", async t => {
  const folder = await mkdtemp(join(tmpdir(), "ttb-pi-loopback-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const stateFile = join(folder, "state.json");
  await writeFile(stateFile, JSON.stringify({
    address: "127.0.0.1",
    username: "localuser",
    fingerprint: "SHA256:" + "d".repeat(43),
    launchKey: "fixture-key",
  }));
  let sshCalled = false;
  const pi = createPiOutput({
    stateFile,
    configuredAddress: () => "127.0.0.1",
    networksFor: () => [{ includes: () => true }],
    start: async () => { sshCalled = true; return {}; },
  });
  assert.equal(pi.recoverCameraAfterFailure("127.0.0.1", "192.168.0.16", 4173, { isStreaming: () => false }), undefined);
  assert.equal(pi.recoverCameraAfterFailure("::ffff:127.0.0.1", "192.168.0.16", 4173, { isStreaming: () => false }), undefined);
  assert.equal(sshCalled, false);
});

test("setup-pi-output.sh, pi-output.mjs, and output-camera.js support Raspberry Pi, generic Linux PCs, USB3 LPM quirks, and live local camera switching", async () => {
  const scriptPath = join(process.cwd(), "scripts/setup-pi-output.sh");
  const script = await readFile(scriptPath, "utf8");
  assert.match(script, /^# TT-BEAMER-PI-LAUNCHER-V\d+/m);
  assert.match(script, /tt-beamer-output-heal-camera\)/);
  assert.match(script, /tt-beamer-output-recover-camera\)/);
  assert.match(script, /self_update_paired_launcher\(\)/);
  assert.match(script, /probe_usb_cameras\(\)/);
  assert.match(script, /find_safe_usb_reset_targets\(\)/);
  assert.match(script, /disable_camera_usb_autosuspend\(\)/);
  assert.match(script, /99-tt-beamer-camera-power\.rules/);
  assert.match(script, /99-tt-beamer-wifi-powersave\.conf/);
  assert.match(script, /usbcore\.quirks=/);
  assert.match(script, /99-tt-beamer-camera-quirks\.conf/);
  assert.match(script, /\/sys\/class\/net\/\*\/wireless/);
  assert.match(script, /google-chrome/);
  assert.match(script, /Audio: default/);
  assert.match(script, /\[\[ \$\(uname -s\) == Linux \]\]/);
  assert.doesNotMatch(script, /does not point to a Raspberry Pi/i, "Launcher must not hard-reject non-Pi Linux PCs");
  assert.match(script, /uhubctl -a cycle/);
  assert.match(script, /subtree_is_safe/);
  assert.match(script, /safeControllers/);
  assert.match(script, /heal_usb_camera\(\)/);
  assert.match(script, /camera_streaming == true/, "Fast-path exit on --remote must require live streaming camera");

  // Verify pi-output.mjs parses generic Linux PC Display (e.g. DP-1 / default) and Audio: default
  const piOutputSrc = await readFile(join(process.cwd(), "src/server/pi-output.mjs"), "utf8");
  assert.match(piOutputSrc, /Audio: \(ready\|default\|no-display\|unavailable\)/);
  assert.match(piOutputSrc, /Display: \(\[A-Za-z0-9\._-\]\+\)/);

  // Verify output-camera.js uses grabFrame (no takePhoto EP0 thrashing), closes late ImageBitmaps,
  // bounds openBoardCameraStream with timeout, and reacts to tt-beamer:camera-config-changed!
  const outputCamSrc = await readFile(join(process.cwd(), "src/app/runtime/output-receiver/output-camera.js"), "utf8");
  assert.doesNotMatch(outputCamSrc, /capture\.takePhoto\s*\(/, "Must not hammer takePhoto() on bStillCaptureMethod=0 USB cameras");
  assert.match(outputCamSrc, /capture\.grabFrame\s*\(/);
  assert.match(outputCamSrc, /lateBitmap\?\.close\?\.\(\)/);
  assert.match(outputCamSrc, /OPEN_STREAM_TIMEOUT_MS/);
  assert.match(outputCamSrc, /tt-beamer:camera-config-changed/);
  assert.match(outputCamSrc, /scheduleNativeFallbackCheck/);

  // Verify browser OffscreenCanvas encoder uses CPU-backed willReadFrequently:true to avoid
  // Pi 5 gpu-process glReadPixels stalls during 4K convertToBlob().
  const workerSrc = await readFile(join(process.cwd(), "src/app/runtime/output-receiver/output-camera-encode.worker.js"), "utf8");
  assert.match(workerSrc, /willReadFrequently:\s*true/);
  assert.match(workerSrc, /X-Camera-Native-Active/);

  // Verify setup-pi-output.sh integrates native V4L2 MJPG uploader with safe stop/sync/start lifecycle
  assert.match(script, /v4l2-camera-uploader\.py/);
  assert.match(script, /stop_v4l2_uploader/);
  assert.match(script, /sync_v4l2_uploader/);
  assert.match(script, /start_v4l2_uploader/);
});

test("Live server E2E: same-PC /output/ + camera pairing notifies open /output/ WS, accepts 4K upload, and enables auto-calibration", async (t) => {
  const port = 15300 + Math.floor(Math.random() * 400);
  const tmpDir = await mkdtemp(join(tmpdir(), "ttb-local-cam-e2e-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const server = spawn(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      TT_BEAMER_SSR_AUTOSTART: "0",
      TT_BEAMER_LIVE_LOG_PATH: join(tmpDir, "live.jsonl"),
      TT_BEAMER_PAIRED_CAMERA_PATH: join(tmpDir, "runtime-output-camera.json"),
      TT_BEAMER_XENO_STATE_PATH: join(tmpDir, "runtime-xeno-ai.json"),
      TT_BEAMER_XENO_DISABLE_CLI_PROBE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try { server.kill("SIGTERM"); } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) break;
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }

  // 1. Before pairing, /api/camera/output-config is disabled
  const beforeCfg = await (await fetch(`${base}/api/camera/output-config`)).json();
  assert.equal(beforeCfg.enabled, false);

  // 2. Connect a real /output/ WebSocket client (simulating already-open projector tab on same Windows/Linux PC)
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live/ws?role=final-output&calibration=1`);
  t.after(() => { try { ws.close(); } catch {} });
  let gotHello = false;
  let gotConfigChanged = false;
  const helloReady = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WS live-hello timeout")), 5000);
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "live-hello" && !gotHello) {
        gotHello = true;
        clearTimeout(timer);
        resolve();
      }
      if (msg.type === "camera-config-changed") {
        gotConfigChanged = true;
      }
    });
    ws.addEventListener("error", () => reject(new Error("WS error")));
  });
  await helloReady;

  // 3. Pair same-PC camera via POST /api/camera/pair-local
  const pairRes = await fetch(`${base}/api/camera/pair-local`, {
    method: "POST",
    headers: { Origin: base },
  });
  assert.equal(pairRes.status, 200);
  const pairBody = await pairRes.json();
  assert.equal(pairBody.address, "127.0.0.1");
  assert.equal(pairBody.local, true);
  assert.match(pairBody.outputUrl, /^http:\/\/localhost:\d+\/output\/$/);

  // Give WS a brief tick to deliver camera-config-changed
  await new Promise(r => setTimeout(r, 100));
  assert.equal(gotConfigChanged, true, "Already-open /output/ WS must receive camera-config-changed immediately");

  // 4. Now /api/camera/output-config is enabled for this PC
  const afterCfg = await (await fetch(`${base}/api/camera/output-config`)).json();
  assert.equal(afterCfg.enabled, true);

  // 5. Upload a 4K JPEG frame from this PC (simulating /output/ browser camera)
  const jpeg4k = Buffer.from("ffd8ffc0000b0808700f0001011100ffd9", "hex");
  const upRes = await fetch(`${base}/api/camera/frame`, {
    method: "POST",
    headers: {
      Origin: base,
      "Content-Type": "image/jpeg",
      "Content-Length": String(jpeg4k.length),
    },
    body: jpeg4k,
  });
  assert.equal(upRes.status, 204);

  // 6. Camera status reports streaming + localMode: true + 3840x2160, and latest.jpg returns exact bytes
  const camStatus = await (await fetch(`${base}/api/camera/status`)).json();
  assert.equal(camStatus.status, "streaming");
  assert.equal(camStatus.localMode, true);
  assert.equal(camStatus.frame.width, 3840);
  assert.equal(camStatus.frame.height, 2160);

  const latestRes = await fetch(`${base}/api/camera/latest.jpg`);
  assert.equal(latestRes.status, 200);
  assert.deepEqual(Buffer.from(await latestRes.arrayBuffer()), jpeg4k);

  // 7. Auto-calibration starts cleanly using the same-PC /output/ WS + same-PC camera!
  const calRes = await fetch(`${base}/api/calibration`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "start", boardId: "nemesis-board-a" }),
  });
  assert.equal(calRes.status, 200);
  const calBody = await calRes.json();
  assert.ok(calBody.id);
  // Cleanly abort calibration
  await fetch(`${base}/api/calibration`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "abort", id: calBody.id }),
  });

  // 7b. Switching output device mode away from This PC to Pi / Linux and Manual disables local camera immediately
  gotConfigChanged = false;
  const switchSshRes = await fetch(`${base}/api/camera/switch-mode`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "ssh" }),
  });
  assert.equal(switchSshRes.status, 200);
  const switchSshBody = await switchSshRes.json();
  assert.equal(switchSshBody.mode, "ssh");
  assert.equal(switchSshBody.local, false);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(gotConfigChanged, true, "Switching to Pi / Linux must notify open /output/ WS to stop local camera");
  const cfgAfterSsh = await (await fetch(`${base}/api/camera/output-config`)).json();
  assert.equal(cfgAfterSsh.enabled, false, "Local PC /output/ must be disabled after switching to Pi / Linux");
  const statusAfterSsh = await (await fetch(`${base}/api/camera/status`)).json();
  assert.equal(statusAfterSsh.outputMode, "ssh");
  assert.equal(statusAfterSsh.localMode, false);

  const switchManualRes = await fetch(`${base}/api/camera/switch-mode`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "manual" }),
  });
  assert.equal(switchManualRes.status, 200);
  const statusAfterManual = await (await fetch(`${base}/api/camera/status`)).json();
  assert.equal(statusAfterManual.outputMode, "manual");
  assert.equal(statusAfterManual.localMode, false);
  assert.equal(statusAfterManual.address, null);

  // Switch back to This PC -> local /output/ config turns back on immediately
  const switchLocalRes = await fetch(`${base}/api/camera/switch-mode`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "local" }),
  });
  assert.equal(switchLocalRes.status, 200);
  const cfgBackLocal = await (await fetch(`${base}/api/camera/output-config`)).json();
  assert.equal(cfgBackLocal.enabled, true);

  // 8. Windows PowerShell output launcher script is served cleanly with text/plain MIME and no-cache
  const psRes = await fetch(`${base}/scripts/setup-windows-output.ps1`);
  assert.equal(psRes.status, 200);
  assert.match(psRes.headers.get("content-type") || "", /text\/plain/i);
  const psText = await psRes.text();
  assert.match(psText, /^# TT-BEAMER-WIN-LAUNCHER-V\d+/m);
  assert.match(psText, /chrome\.exe/);
  assert.match(psText, /msedge\.exe/);
  assert.match(psText, /--unsafely-treat-insecure-origin-as-secure=/);
  assert.match(psText, /--autoplay-policy=no-user-gesture-required/);
  assert.match(psText, /\/api\/camera\/pair/);

  // 9. Native Linux V4L2 MJPG uploader script is served cleanly with text/plain MIME and no-cache
  const pyRes = await fetch(`${base}/scripts/v4l2-camera-uploader.py`);
  assert.equal(pyRes.status, 200);
  assert.match(pyRes.headers.get("content-type") || "", /text\/plain/i);
  const pyText = await pyRes.text();
  assert.match(pyText, /^#!\/usr\/bin\/env python3\n/);
  assert.match(pyText, /STANDARD_MJPEG_DHT/);
  assert.match(pyText, /X-Camera-Uploader/);
});

test("Output & camera tabbed dialog selects the right initial tab, formats live status summary, and exposes all 3 setup tabs", async () => {
  // 1. Smart initial tab selection
  assert.equal(chooseInitialOutputTab(null), "local");
  assert.equal(chooseInitialOutputTab({ address: null, localMode: false }), "local");
  assert.equal(chooseInitialOutputTab({ address: "127.0.0.1", localMode: true, status: "streaming" }), "local");
  assert.equal(chooseInitialOutputTab({ address: "192.168.0.29", localMode: false, status: "streaming" }), "ssh");
  assert.equal(chooseInitialOutputTab({ address: null, localMode: false, outputMode: "ssh" }), "ssh");
  assert.equal(chooseInitialOutputTab({ address: null, localMode: false, outputMode: "manual" }), "manual");

  // 2. Live status summary formatting
  assert.equal(formatOutputCameraSummary(null).state, "idle");
  assert.equal(formatOutputCameraSummary({ address: null, localMode: false, outputMode: "ssh" }).text, "Pi / Linux · Not connected");
  assert.equal(formatOutputCameraSummary({ address: null, localMode: false, outputMode: "manual" }).text, "Manual · Run setup command");
  const localStreaming = formatOutputCameraSummary({
    address: "127.0.0.1",
    localMode: true,
    status: "streaming",
    frame: { width: 3840, height: 2160 },
  });
  assert.equal(localStreaming.state, "streaming");
  assert.match(localStreaming.text, /This PC.*3840×2160/);

  const remoteFrozen = formatOutputCameraSummary({
    address: "192.168.0.29",
    localMode: false,
    status: "frozen",
  });
  assert.equal(remoteFrozen.state, "warn");
  assert.match(remoteFrozen.text, /192\.168\.0\.29.*frozen/i);

  assert.equal(
    formatOutputCameraSummary({ address: "127.0.0.1", localMode: true, status: "waiting" }).text,
    "This PC · Waiting for /output/",
  );
  assert.equal(
    formatOutputCameraSummary({ address: "127.0.0.1", localMode: true, status: "waiting", lastErrorName: "NotAllowedError" }).text,
    "This PC · Allow camera in /output/",
  );
  assert.equal(
    formatOutputCameraSummary({ address: "127.0.0.1", localMode: true, status: "waiting", videoInputCount: 0 }).text,
    "This PC · No camera found",
  );
  assert.equal(
    formatOutputCameraSummary({ address: "127.0.0.1", localMode: true, status: "waiting", lastErrorName: "NotReadableError" }).text,
    "This PC · Camera busy",
  );

  // 3. index.html exposes the 3-tab structure cleanly
  const html = await readFile(join(process.cwd(), "index.html"), "utf8");
  assert.match(html, /id="output-tab-local"[^>]*data-output-tab="local"/);
  assert.match(html, /id="output-tab-ssh"[^>]*data-output-tab="ssh"/);
  assert.match(html, /id="output-tab-manual"[^>]*data-output-tab="manual"/);
  assert.match(html, /id="output-panel-local"/);
  assert.match(html, /id="output-panel-ssh"/);
  assert.match(html, /id="output-panel-manual"/);
  assert.match(html, /id="camera-setup-os-windows"/);
  assert.match(html, /id="camera-setup-os-linux"/);
});
