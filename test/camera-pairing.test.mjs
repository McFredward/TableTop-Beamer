import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCameraPairing, readPairedCameraAddress, readPairedCameraConfig } from "../src/server/camera-pairing.mjs";

test("one-time pairing records the request's actual IPv4 address and persists it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ttb-camera-pair-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "camera.json");
  const seen = [];
  const pairing = createCameraPairing({ file, setAddress: (address) => seen.push(address) });
  assert.equal(readPairedCameraAddress(file), null);
  const { token } = pairing.issue();
  assert.equal(await pairing.accept("192.0.2.81", "0".repeat(32)), 403);
  assert.equal(await pairing.accept("2001:db8::81", token), 403);
  assert.equal(await pairing.accept("::ffff:192.0.2.81", token), 204);
  assert.equal(await pairing.accept("192.0.2.82", token), 403);
  assert.equal(readPairedCameraAddress(file), "192.0.2.81");
  assert.deepEqual(seen, ["192.0.2.81"]);
});

test("renewing a setup command invalidates the old token and expired tokens can't pair", async () => {
  const fail = () => assert.fail("The rejected tokens must not change the address");
  const pairing = createCameraPairing({ setAddress: fail });
  const first = pairing.issue().token;
  pairing.issue();
  assert.equal(await pairing.accept("192.0.2.81", first), 403);
  const expired = createCameraPairing({ setAddress: fail, lifetimeMs: -1 });
  assert.equal(await expired.accept("192.0.2.81", expired.issue().token), 403);
});

test("same-PC local pairing persists 127.0.0.1, normalizes IPv6 ::1, and invalidates pending remote invites", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ttb-camera-pair-local-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "camera.json");
  const seen = [];
  const pairing = createCameraPairing({ file, setAddress: (address) => seen.push(address) });

  // Issue a remote invite, then switch to local PC pairing -> remote invite must be invalidated
  const { token } = pairing.issue();
  assert.equal(await pairing.pairLocal(), 204);
  assert.equal(readPairedCameraAddress(file), "127.0.0.1");
  assert.deepEqual(seen, ["127.0.0.1"]);
  assert.equal(await pairing.accept("192.0.2.81", token), 403);

  // Token acceptance from IPv6 loopback ::1 normalizes cleanly to 127.0.0.1
  const localToken = pairing.issue().token;
  assert.equal(await pairing.accept("::1", localToken), 204);
  assert.equal(readPairedCameraAddress(file), "127.0.0.1");
});

test("setMode persists explicit local / ssh / manual output device switches cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ttb-camera-modes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "camera.json");
  const seen = [];
  const pairing = createCameraPairing({ file, setAddress: (address) => seen.push(address) });

  assert.equal(await pairing.setMode("local"), 204);
  assert.deepEqual(readPairedCameraConfig(file), { address: "127.0.0.1", mode: "local" });

  assert.equal(await pairing.setMode("ssh", { address: "192.168.0.29" }), 204);
  assert.deepEqual(readPairedCameraConfig(file), { address: "192.168.0.29", mode: "ssh" });

  assert.equal(await pairing.setMode("manual"), 204);
  assert.deepEqual(readPairedCameraConfig(file), { address: null, mode: "manual" });

  assert.equal(await pairing.setMode("ssh", { address: "127.0.0.1" }), 204);
  assert.deepEqual(readPairedCameraConfig(file), { address: null, mode: "ssh" });
  assert.deepEqual(seen, ["127.0.0.1", "192.168.0.29", null, null]);
});
