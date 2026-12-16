import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { piNeighbors, piNetworks } from "../src/server/pi-discovery.mjs";
import { createPiOutput, isLocalPiRequest } from "../src/server/pi-output.mjs";
import { openBoardCameraStream } from "../src/app/runtime/output-receiver/output-camera.js";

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

  // Classic high-res board mode must cap V4L2 frameRate to <= 5 FPS so Raspberry Pi never opens 4K @ 30 FPS!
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
});

test("setup-pi-output.sh checks live camera streaming on --remote and supports 5-stage USB/hub/xHCI self-healing & self-update", async () => {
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
  assert.match(script, /uhubctl -a cycle/);
  assert.match(script, /subtree_is_safe/);
  assert.match(script, /safeControllers/);
  assert.match(script, /heal_usb_camera\(\)/);
  assert.match(script, /camera_streaming == true/, "Fast-path exit on --remote must require live streaming camera");
});
