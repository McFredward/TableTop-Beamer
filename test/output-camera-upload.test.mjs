import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { createOutputCameraUpload } from "../src/server/output-camera-upload.mjs";

// SOI, baseline SOF with 3840x2160 dimensions, EOI.
const jpeg = Buffer.from("ffd8ffc0000b0808700f0001011100ffd9", "hex");
const address = "192.0.2.29";

function request(remoteAddress = address, headers = {}) {
  return {
    socket: { remoteAddress },
    headers: {
      host: "192.0.2.80:4173",
      origin: "http://192.0.2.80:4173",
      "content-type": "image/jpeg",
      "content-length": String(jpeg.length),
      ...headers,
    },
  };
}

test("camera configuration and uploads are limited to the configured client and origin", async () => {
  const camera = createOutputCameraUpload({ address });
  const read = () => assert.fail("The body must not be read");
  assert.deepEqual(createOutputCameraUpload().config(request()), { enabled: false });
  assert.deepEqual(camera.config(request("192.0.2.21")), { enabled: false });
  assert.deepEqual(camera.config(request("::ffff:" + address)), { enabled: true, fps: 10, highRes: false });
  assert.equal((await camera.upload(request("192.0.2.21"), read)).code, 403);
  assert.equal((await camera.upload(request(address, { origin: "http://example.com" }), read)).code, 403);
  assert.equal((await camera.upload(request(address, { "content-type": "text/plain" }), read)).code, 415);
  assert.equal((await camera.upload(request(address, { "content-length": String(9 * 1024 * 1024) }), read)).code, 413);
});

test("only complete, fresh camera frames become available to consumers", async () => {
  const camera = createOutputCameraUpload({ address, staleMs: 35 });
  assert.equal(camera.snapshot().status, "waiting");
  assert.equal((await camera.upload(request(), async () => Buffer.alloc(jpeg.length))).code, 400);

  let finish;
  const upload = camera.upload(request(), () => new Promise((resolve) => { finish = resolve; }));
  assert.equal((await camera.upload(request(), () => assert.fail())).code, 429);
  finish(jpeg);
  assert.equal((await upload).code, 204);
  assert.equal(camera.latestFrame().jpeg, jpeg);
  const { frame, status, framesReceived } = camera.snapshot();
  assert.equal(status, "streaming");
  assert.equal(framesReceived, 1);
  assert.equal(frame.width, 3840);
  assert.equal(frame.height, 2160);
  assert.equal(frame.sequence, 1);

  await sleep(45);
  assert.equal(camera.latestFrame(), null);
  assert.equal(camera.snapshot().status, "stale");
});

test("output-camera diagnostic status is stored for the paired client and cleared on frame arrival", async () => {
  const camera = createOutputCameraUpload({ address, staleMs: 200 });
  const payload = Buffer.from(JSON.stringify({ detail: "Board camera device busy on the Pi (retrying automatically…)." }));
  assert.equal((await camera.reportStatus(request("192.0.2.21"), async () => payload)).code, 403);
  assert.equal((await camera.reportStatus(request(address, { "content-type": "application/json" }), async () => payload)).code, 204);
  assert.equal(camera.snapshot().detail, "Board camera device busy on the Pi (retrying automatically…).");

  camera.setHealingState({ active: true, outcome: "healing (NotFoundError)" });
  assert.equal(camera.snapshot().healing, true);
  const healRes = await camera.reportStatus(
    request(address, { "content-type": "application/json" }),
    async () => Buffer.from(JSON.stringify({ detail: "No USB board camera detected", errorName: "NotFoundError", consecutiveFailures: 2, healRequested: true })),
  );
  assert.equal(healRes.code, 204);
  assert.equal(healRes.headers["X-Camera-Healing"], "1");
  assert.equal(healRes.report.healRequested, true);

  assert.equal((await camera.upload(request(), async () => jpeg)).code, 204);
  assert.equal(camera.snapshot().status, "streaming");
  assert.equal(camera.snapshot().detail, null);
  assert.equal(camera.snapshot().healing, false);
});

test("highResMode calibration keeps camera generation stable across slower frame gaps", async () => {
  const camera = createOutputCameraUpload({ address, staleMs: 35 });
  assert.equal((await camera.upload(request(), async () => jpeg)).code, 204);
  const gen1 = camera.latestFrame().generation;

  camera.setHighResMode(true);
  await sleep(55); // Exceeds normal staleMs=35, well within 10s calibration headroom!
  assert.ok(camera.latestFrame(), "Frame must stay fresh during highResMode calibration");
  assert.equal((await camera.upload(request(), async () => jpeg)).code, 204);
  assert.equal(camera.latestFrame().generation, gen1, "Generation must NOT increment during highResMode calibration");

  camera.setHighResMode(false);
});

test("repeated byte-identical JPEG frames trigger frozen-camera detection and clear once a fresh frame arrives", async () => {
  const camera = createOutputCameraUpload({
    address,
    staleMs: 500,
    frozenFrameCount: 4,
    frozenWindowMs: 25,
  });
  // Distinct second valid JPEG (1920x1080 SOF)
  const freshJpeg = Buffer.from("ffd8ffc0000b080438078001011100ffd9", "hex");

  assert.equal((await camera.upload(request(), async () => jpeg)).code, 204);
  assert.equal(camera.snapshot().status, "streaming");
  assert.equal(camera.snapshot().frozen, false);

  await sleep(30);
  await camera.upload(request(), async () => jpeg);
  await camera.upload(request(), async () => jpeg);
  const frozenUpload = await camera.upload(request(), async () => jpeg);
  assert.equal(frozenUpload.code, 204);
  assert.equal(frozenUpload.frozen, true);
  assert.equal(frozenUpload.headers["X-Camera-Frozen"], "1");
  assert.equal(camera.latestFrame(), null, "Frozen camera must NOT return stale frames to vision/Xeno");
  assert.equal(camera.snapshot().status, "frozen");
  assert.equal(camera.snapshot().frozen, true);

  // New distinct JPEG frame recovers camera immediately!
  const recovered = await camera.upload(
    request(address, { "content-length": String(freshJpeg.length) }),
    async () => freshJpeg,
  );
  assert.equal(recovered.code, 204);
  assert.equal(recovered.frozen, false);
  assert.equal(camera.snapshot().status, "streaming");
  assert.equal(camera.snapshot().frozen, false);
  assert.equal(camera.latestFrame().jpeg, freshJpeg);
});

test("same-PC Windows/Linux loopback camera mode (127.0.0.1 / ::1 / same-host LAN IP) works while blocking remote peers", async () => {
  const camera = createOutputCameraUpload({ address: "::1", staleMs: 500 });
  assert.equal(camera.snapshot().address, "127.0.0.1");
  assert.equal(camera.snapshot().localMode, true);

  // Accepts IPv4 loopback, IPv6 loopback ::1, IPv4-mapped loopback, and same-host LAN IPv4
  assert.equal(camera.config(request("127.0.0.1", { host: "localhost:4173", origin: "http://localhost:4173" })).enabled, true);
  assert.equal(camera.config(request("::1", { host: "localhost:4173", origin: "http://localhost:4173" })).enabled, true);
  assert.equal(camera.config(request("::ffff:127.0.0.1", { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" })).enabled, true);
  assert.equal(camera.config({
    socket: { remoteAddress: "192.168.0.16", localAddress: "192.168.0.16" },
    headers: { host: "192.168.0.16:4173", origin: "http://192.168.0.16:4173" },
  }).enabled, true);

  // Rejects other devices on the LAN!
  assert.equal(camera.config({
    socket: { remoteAddress: "192.168.0.99", localAddress: "192.168.0.16" },
    headers: { host: "192.168.0.16:4173", origin: "http://192.168.0.16:4173" },
  }).enabled, false);

  // Upload over IPv6 loopback (::1, standard http://localhost:4173 on Windows/Linux) succeeds!
  const uploadRes = await camera.upload(
    request("::1", { host: "localhost:4173", origin: "http://localhost:4173" }),
    async () => jpeg,
  );
  assert.equal(uploadRes.code, 204);
  assert.equal(camera.snapshot().status, "streaming");
  assert.equal(camera.snapshot().localMode, true);
  assert.equal(camera.latestFrame().jpeg, jpeg);
});

test("native Linux V4L2 uploader claims nativeActive, disables browser capture, and releases cleanly on exit or TTL expiry", async () => {
  const camera = createOutputCameraUpload({ address, staleMs: 60, nativeUploaderTtlMs: 80 });

  // Initially browser capture is enabled
  assert.deepEqual(camera.config(request(address)), { enabled: true, fps: 10, highRes: false });
  assert.equal(camera.snapshot().nativeUploader, false);

  // Native uploader claims nativeActive via output-status
  const claim = await camera.reportStatus(
    request(address, { "content-type": "application/json", "x-camera-uploader": "native" }),
    async () => Buffer.from(JSON.stringify({ nativeActive: true, detail: "" })),
  );
  assert.equal(claim.code, 204);
  assert.equal(claim.nativeTransition, true);
  assert.equal(camera.snapshot().nativeUploader, true);

  // Browser client sees enabled:false + nativeActive:true, while native client still sees enabled:true
  // AND isPairedPeer() stays true so /output/ auto-calibration still recognizes the paired Pi!
  assert.deepEqual(camera.config(request(address)), { enabled: false, nativeActive: true, fps: 10, highRes: false });
  assert.equal(camera.isPairedPeer(request(address)), true);
  assert.equal(camera.isPairedPeer(request("192.168.0.99")), false);
  assert.deepEqual(camera.config(request(address, { "x-camera-uploader": "native" })), { enabled: true, fps: 10, highRes: false });

  // Browser upload during native mode receives X-Camera-Native-Active: 1 so Chromium yields /dev/video0
  const browserUp = await camera.upload(request(address), async () => jpeg);
  assert.equal(browserUp.code, 204);
  assert.equal(browserUp.headers["X-Camera-Native-Active"], "1");

  // Native frame upload refreshes nativeActive without setting X-Camera-Native-Active on itself
  const nativeUp = await camera.upload(request(address, { "x-camera-uploader": "native" }), async () => jpeg);
  assert.equal(nativeUp.code, 204);
  assert.equal(nativeUp.headers["X-Camera-Native-Active"], undefined);

  // Explicit nativeActive:false immediately restores browser fallback
  const release = await camera.reportStatus(
    request(address, { "content-type": "application/json", "x-camera-uploader": "native" }),
    async () => Buffer.from(JSON.stringify({ nativeActive: false })),
  );
  assert.equal(release.code, 204);
  assert.equal(release.nativeTransition, true);
  assert.deepEqual(camera.config(request(address)), { enabled: true, fps: 10, highRes: false });
  assert.equal(camera.snapshot().nativeUploader, false);

  // Unclean native uploader crash expires automatically via TTL so browser fallback takes over
  const nativeUp2 = await camera.upload(request(address, { "x-camera-uploader": "native" }), async () => jpeg);
  assert.equal(nativeUp2.nativeTransition, true);
  assert.equal(camera.config(request(address)).enabled, false);
  await sleep(95);
  assert.equal(camera.config(request(address)).enabled, true);
  assert.equal(camera.snapshot().nativeUploader, false);
});

test("v4l2-camera-uploader.py chooses exact MJPG modes and cleanly negotiates EBUSY yield with /output/ browser", () => {
  const pyCode = `
import errno, importlib.util
spec = importlib.util.spec_from_file_location("v4l2_up", "scripts/v4l2-camera-uploader.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

modes = [(3840, 2160, [30.0, 60.0]), (1920, 1080, [15.0, 30.0]), (1280, 720, [15.0, 30.0])]
assert mod.choose_mjpg_mode(modes, high_res=True, target_fps=2) == (3840, 2160, 30)
assert mod.choose_mjpg_mode(modes, high_res=False, target_fps=10) == (1920, 1080, 15)
assert mod.choose_mjpg_mode(modes, high_res=False, target_fps=15) == (1280, 720, 15)
assert mod.choose_mjpg_mode(modes, high_res=False, target_fps=20) == (1280, 720, 30)

class DummyClient:
    def __init__(self):
        self.posts = []
    def post_status(self, payload, timeout=3.0):
        self.posts.append(payload)
        return 204, {}, b""

attempts = {"n": 0}
class YieldingStream:
    def __init__(self, dev, w, h, fps):
        self.width, self.height, self.fps = w, h, fps
    def open(self):
        attempts["n"] += 1
        if attempts["n"] < 3:
            raise OSError(errno.EBUSY, "Device or resource busy")

c1 = DummyClient()
st, claimed = mod.open_stream_with_yield(
    "/dev/video0", 1920, 1080, 15, c1, False,
    stream_cls=YieldingStream, sleep_fn=lambda _s: None, yield_retries=5,
)
assert claimed is True and st.width == 1920 and attempts["n"] == 3
assert c1.posts == [{"nativeActive": True, "detail": ""}]

class StuckStream:
    def __init__(self, dev, w, h, fps):
        pass
    def open(self):
        raise OSError(errno.EBUSY, "Device or resource busy")

c2 = DummyClient()
raised = False
try:
    mod.open_stream_with_yield(
        "/dev/video0", 1920, 1080, 15, c2, False,
        stream_cls=StuckStream, sleep_fn=lambda _s: None, yield_retries=3,
    )
except OSError as exc:
    raised = (exc.errno == errno.EBUSY)
assert raised
assert c2.posts == [{"nativeActive": True, "detail": ""}, {"nativeActive": False}]
`;
  execFileSync("python3", ["-c", pyCode], { cwd: process.cwd(), stdio: "pipe" });
});
