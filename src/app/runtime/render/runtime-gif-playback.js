// GIF playback cache + frame getter module.
//
// Owns the decoded-frame cache (per gif path), the lazy-decode
// pipeline (ImageDecoder fast path + parser fallback via the
// runtime-gif-decoder module), the per-frame getter used by the
// draw loop, and the asset prewarming helpers.
//
// Dependencies injected via ctx:
//   state                             — runtime state (for error logging)
//   logRender                         — log channel
//   gifDecoder                        — window.TT_BEAMER_RUNTIME_GIF_DECODER
//   ROOM_GIF_ANIMATION_ASSETS         — room-gif path map
//   clampGifPlaybackSpeed             — helper
//   clampRoomOpacity                  — helper
(() => {
  let ctx = null;

  const gifPlaybackCacheByPath = new Map();

  function init(dependencies) {
    ctx = dependencies;
  }

  // Phase 30 B2 h8: GIF lifecycle probes. Diagnostic ground-truth for
  // Pi-side failures where GIFs don't start/stop. Logs only on /output/
  // (final-output role) and dedupes per (event:path:status) so the
  // console doesn't flood. Drop these tags after the issue is diagnosed.
  // h10 hotfix: Drop the per-(event:path:status) dedupe — for diagnosing
  // intermittent "some GIFs don't start" we MUST see retry events. The
  // log volume on /output/ is bounded by the GIF count anyway. Also
  // print path as a flat string (so it's grep-able) instead of {object}.
  function _gifProbe(event, payload = {}) {
    try {
      if (ctx?.outputRole !== ctx?.OUTPUT_ROLE_FINAL) return;
      const path = String(payload.path || "").split("/").pop().slice(0, 60);
      const extras = Object.entries(payload)
        .filter(([k]) => k !== "path")
        .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
        .join(" ");
      // eslint-disable-next-line no-console
      console.log(`[gif-probe] ${event} ${path} ${extras}`);
    } catch (_) { /* never let probe break render path */ }
  }

  function getGifPlaybackCacheEntry(path) {
    if (!path) {
      return null;
    }
    if (!gifPlaybackCacheByPath.has(path)) {
      const entry = {
        status: "idle",
        frames: [],
        totalDurationMs: 0,
        error: null,
        promise: null,
      };
      gifPlaybackCacheByPath.set(path, entry);
    }
    return gifPlaybackCacheByPath.get(path) ?? null;
  }

  async function decodeGifPlaybackFrames(path, entry) {
    const _decodeStartedAt = performance.now();
    _gifProbe("decode-start", { path, attempt: entry?.failureAttemptCount || 0 });
    // Phase 28 B5: append `?v=<hash>` to the network URL so a re-upload of the
    // same path (different bytes) bypasses (a) the browser HTTP cache and
    // (b) keeps the in-memory `gifPlaybackCacheByPath` Map keyed by the raw
    // `path` (so asset-picker delete logic still finds the right entry). The
    // resolver returns `path` unchanged when the manifest has no entry (e.g.
    // built-in `coded-effect.fallback` paths).
    const resolvedUrl = window.TT_BEAMER_RUNTIME_ASSET_MANIFEST?.resolveAssetUrlWithHash?.(path) ?? path;
    _gifProbe("fetch-start", { path, url: resolvedUrl.slice(-80) });
    // Phase-31 h15 (2026-05-06): hardware-agnostic GIF fetch reliability.
    //
    // The h14 global fetch mutex was actively HARMFUL: when one fetch
    // hung (Chromium-under-Xvfb broken keep-alive pool deadlock), the
    // mutex never released and EVERY subsequent GIF fetch blocked
    // forever — one stalled GIF cascaded into all GIFs missing.
    //
    // Replaced by per-fetch AbortController + 4 s timeout + bounded
    // retry (helper module src/app/lib/shared/fetch-with-retry.js).
    // Pairs with server-side Connection: close on
    // /resources/animations/* (server.mjs handleStaticFile +
    // src/server/static-resource-headers.mjs) which prevents Chromium
    // from reusing broken keep-alive sockets in the first place.
    // Hardware-agnostic — works the same on Pi-direct, dashboard
    // preview, SSR Chromium tab, every receiver.
    const fetchHelper = window.TT_BEAMER_FETCH_WITH_RETRY?.fetchWithAbortAndRetry;
    if (typeof fetchHelper !== "function") {
      // Loader ordering bug — fetch-with-retry.js must be loaded
      // before runtime-gif-playback.js. Surface loudly so a smoke run
      // catches it, but fall back to a plain fetch so /output/ never
      // hard-fails on a misconfigured deploy (D-B4: "no black screen").
      // eslint-disable-next-line no-console
      console.warn("[gif-playback] TT_BEAMER_FETCH_WITH_RETRY missing — using plain fetch");
    }
    // Cache mode: `cache: "default"` lets Chromium use its disk cache when
    // the URL+hash matches. The `?v=<hash>` query (Phase-28 B5) already
    // forces a fresh request when the asset bytes change, so we don't
    // need `no-store`. h14's `no-store` was added on a hunch about
    // keep-alive state but it actively bypasses the disk cache, which
    // means every warmup/board-switch re-downloads the same bytes — and
    // turns out it doesn't help with the underlying hang. Default mode
    // is the right hardware-agnostic choice.
    const response = fetchHelper
      ? await fetchHelper({
          url: resolvedUrl,
          init: { cache: "default" },
          timeoutMs: 4000,
          maxAttempts: 2,
          onProbe: (event, payload) => _gifProbe(event, { path, ...payload }),
        })
      : await fetch(resolvedUrl, { cache: "default" });
    if (!response.ok) {
      throw new Error(`GIF fetch failed (${response.status})`);
    }
    _gifProbe("fetch-headers-ok", { path, status: response.status, ms: Math.round(performance.now() - _decodeStartedAt) });
    const data = await response.arrayBuffer();
    _gifProbe("fetch-bytes-ok", { path, bytes: data.byteLength, ms: Math.round(performance.now() - _decodeStartedAt) });
    // Pi/Chromium reports canDecodeGifFramesWithImageDecoder=true but
    // a specific GIF can still throw mid-decode (memory pressure on
    // large GIFs, malformed frames, transient decoder state). Without
    // a try/catch the failure left entry.status="fallback" and
    // getGifPlaybackFrame returned null forever for that GIF, even
    // though the parser path could have decoded it. Wrapping the
    // ImageDecoder block lets us fall through to the parser exactly
    // as if the API weren't available — the path is byte-identical
    // for the synchronous JS GIF parser.
    //
    // Phase 30 B2 h9: on /output/ ALWAYS use the parser path. The
    // ImageDecoder API allocates GPU-backed ImageBitmap per frame; on
    // Pi VC4 with large GIFs (slime.gif 22 MB ~150 frames × ~1 MB each
    // = ~150 MB GPU) the cumulative texture memory triggers
    // CONTEXT_LOST_WEBGL on the WebGL warp context — confirmed by user
    // UAT log showing the loss right after slime decode-start, with
    // subsequent "mesh-warp shader error: null" spam in the draw loop
    // and ALL further GIF decode promises hanging because the
    // ImageDecoder is killed by the context loss. The parser produces
    // canvas-backed frames in CPU memory: slower per frame but no GPU
    // pressure, so no context loss. Dashboard role keeps the
    // ImageDecoder fast path since dashboard doesn't have the WebGL
    // warp competing for GPU memory.
    const isFinalOutput = ctx.outputRole === ctx.OUTPUT_ROLE_FINAL;
    // h13 hotfix (2026-05-06): REVERT h11's fast-path-on-SSR gate.
    // CDP probes showed ImageDecoder.tracks.ready hangs INDEFINITELY
    // for fire.gif and slime.gif on the SSR Chromium tab even with
    // 6s Promise.race timeout (timeout never fires — appears the
    // ImageDecoder constructor itself blocks the microtask queue or
    // there's a Chromium 131 + libgif quirk under Xvfb). Solution:
    // /output/ goes through the PARSER (Phase-30 closure path).
    // Dashboard keeps ImageDecoder fast path. SSR-tab safety: parser
    // doesn't yield (h11 already fixed yieldBetweenFrames Pi-only).
    const __ttbEnv =
      (typeof window !== "undefined"
        && window.TT_BEAMER_RUNTIME_ENV?.getRuntimeEnvironment?.()) ?? "pi";
    const isPiVc4ForFastPath = __ttbEnv === "pi";
    if (!isFinalOutput && ctx.gifDecoder.canDecodeGifFramesWithImageDecoder()) {
      try {
        const decoder = new ImageDecoder({ data, type: "image/gif" });
        // h12: timeout on tracks.ready too. slime.gif (22 MB) was observed
        // to hang inside tracks.ready forever in Chromium 131 under Xvfb,
        // never reaching decode-frames-start. 6 s ceiling so the parser
        // fallback can kick in. Per-frame timeouts (below) catch mid-decode
        // hangs separately.
        await Promise.race([
          decoder.tracks.ready,
          new Promise((_, rej) => setTimeout(() => rej(new Error("tracks-ready-timeout")), 6000)),
        ]);
        const frameCount = Math.max(1, Number(decoder.tracks?.selectedTrack?.frameCount) || 1);
        _gifProbe("decode-frames-start", { path, frameCount });
        const frames = [];
        let totalDurationMs = 0;
        for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
          // h12 hotfix (2026-05-06): per-frame timeout. fire.gif on the
          // SSR-Chromium-tab has been observed to hang inside decoder
          // .decode({ frameIndex }) for an entire frame indefinitely. We
          // race the decode against a 4 s timeout and abort to the
          // parser fallback if any single frame stalls — so a malformed
          // or quirky-encoded GIF can never deadlock the warm queue.
          const _frameStarted = performance.now();
          let result;
          try {
            result = await Promise.race([
              decoder.decode({ frameIndex }),
              new Promise((_, rej) =>
                setTimeout(() => rej(new Error(`frame-${frameIndex}-timeout`)), 4000),
              ),
            ]);
          } catch (frameErr) {
            _gifProbe("decode-frame-stall", {
              path,
              frameIndex,
              ms: Math.round(performance.now() - _frameStarted),
              err: String(frameErr?.message || frameErr).slice(0, 60),
            });
            throw frameErr; // fall through to parser branch below
          }
          const { image } = result;
          const durationMs = Math.max(16, Math.round((Number(image.duration) || 100000) / 1000));
          const bitmap = await createImageBitmap(image);
          image.close();
          frames.push({ bitmap, durationMs });
          totalDurationMs += durationMs;
          // Progress probe every 10 frames so we can see where decode hangs.
          if (frameIndex > 0 && frameIndex % 10 === 0) {
            _gifProbe("decode-progress", {
              path,
              done: frameIndex,
              total: frameCount,
              ms: Math.round(performance.now() - _decodeStartedAt),
            });
          }
        }
        decoder.close?.();
        entry.frames = frames;
        entry.totalDurationMs = Math.max(16, totalDurationMs);
        entry.status = "ready";
        entry.error = null;
        _gifProbe("decode-success", {
          path,
          frames: frames.length,
          ms: Math.round(performance.now() - _decodeStartedAt),
          via: "image-decoder",
        });
        // h17: expose last decoder method for the diagnostic overlay.
        try { window.__TT_BEAMER_LAST_GIF_DECODE_METHOD__ = "image-decoder"; } catch (_) {}
        return;
      } catch (error) {
        ctx.logRender.warn("gif_image_decoder_failed_fallback_to_parser", {
          event: "gif-image-decoder-failed",
          path,
          error: String(error?.message || error),
        });
        _gifProbe("fast-path-failed", {
          path,
          err: String(error?.message || error).slice(0, 80),
        });
        // intentional fall-through to the parser branch below
      }
    }

    // Parser path: always on /output/, fallback elsewhere. Parser is
    // ASYNC (Phase 30 B2 h11) so we await it. With
    // `yieldBetweenFrames=true` on /output/, the parser awaits
    // setTimeout(0) between frames — keeps the main thread responsive
    // and prevents Pi VC4 GPU driver from reaping the WebGL context
    // during long parses. Decoder sets entry.status="ready" on success.
    // h11 hotfix (2026-05-06): yieldBetweenFrames is a Pi-VC4-specific
    // GL-watchdog defense (Phase-30 T14 rAF yield). On SSR-Chromium-tab
    // under Xvfb, rAF is throttled by Chromium's internal "tab not really
    // visible" heuristics even with h9's anti-throttling flags applied.
    // The yield then never resolves and the parser hangs mid-decode —
    // CDP-captured probe confirmed: malfunction.gif decoded in 1189ms,
    // but burst.gif/fire.gif got `trigger-null status=loading` repeating
    // 696× across the test run with no completion. The SSR tab does NOT
    // run WebGL (canvas is software-rasterized) so no GL watchdog
    // concern → safe to skip the yield.
    //
    // Same logic for bakeImageBitmap: the no-bitmap path is a Pi-VC4 GPU
    // memory pressure defense, irrelevant on the server-class iGPU.
    // h11: reuse __ttbEnv from the fast-path decision earlier in this fn.
    const isPiVc4 = isPiVc4ForFastPath;
    await ctx.gifDecoder.decodeGifPlaybackFramesWithParser(data, entry, {
      yieldBetweenFrames: isPiVc4, // Pi-VC4 only — GL watchdog defense
      bakeImageBitmap: !isPiVc4, // bake on dashboard + SSR tab; skip on Pi (GPU memory)
      isFinalOutput, // h8: keep cap on /output/ paths (Phase-30 closure)
      // Phase 58-w3.8k: on non-Pi (SSR tab / desktop), yield a
      // macrotask after ~12 ms of accumulated synchronous parse work so
      // the rAF draw loop keeps painting during a cold decode — a
      // fully-synchronous freeze.gif parse blocked the SSR main thread
      // 3555 ms and froze the projected stream (first-trigger UAT).
      // setTimeout-based (NOT rAF) so the h11 Xvfb-rAF-throttling hang
      // cannot recur. 0 on Pi — it keeps its rAF yield above.
      yieldTimeBudgetMs: isPiVc4 ? 0 : 12,
    });
    if (entry.status === "ready") {
      _gifProbe("decode-success", {
        path,
        frames: entry.frames.length,
        ms: Math.round(performance.now() - _decodeStartedAt),
        via: "parser",
      });
      // h17: expose last decoder method for the diagnostic overlay.
      try { window.__TT_BEAMER_LAST_GIF_DECODE_METHOD__ = "parser"; } catch (_) {}
    }
  }

  // Phase-31 h17: expose live cache state counters under a stable global
  // so the SSR publisher's stats reporter can surface "ready/loading/
  // fallback" counts in the consumer's diagnostic overlay. Updated on
  // every entry mutation by walking the Map at read-time (cheap — caches
  // hold tens of entries at most).
  function _refreshGifCacheCountsGlobal() {
    try {
      let ready = 0, loading = 0, fallback = 0, idle = 0;
      for (const entry of gifPlaybackCacheByPath.values()) {
        if (entry.status === "ready") ready += 1;
        else if (entry.status === "loading") loading += 1;
        else if (entry.status === "fallback") fallback += 1;
        else idle += 1;
      }
      window.__TT_BEAMER_GIF_CACHE_COUNTS__ = {
        ready,
        loading,
        fallback,
        idle,
        total: gifPlaybackCacheByPath.size,
      };
    } catch (_) { /* never let diag bookkeeping break render path */ }
  }

  function ensureGifPlaybackReady(path) {
    const entry = getGifPlaybackCacheEntry(path);
    if (!entry) {
      return null;
    }
    if (entry.status === "ready" || entry.status === "loading") {
      return entry;
    }
    // Phase 30 B2 Candidate B: "fallback" is no longer terminal. After a
    // backoff (default 1000ms, doubling per attempt up to 8000ms) we reset
    // to "idle" and re-attempt the decode. This addresses transient Pi
    // ImageDecoder failures under load (slime.gif 22 MB + concurrent
    // decodes) where the original Phase-26-h9 try/catch fell through to
    // the parser, but the parser ALSO failed under the same memory
    // pressure → entry stayed in "fallback" until page reload.
    if (entry.status === "fallback") {
      const now = Date.now();
      const lastAttemptAt = entry.lastFailureAt || 0;
      const attemptCount = entry.failureAttemptCount || 1;
      const backoffMs = Math.min(8000, 1000 * Math.pow(2, attemptCount - 1));
      if (now - lastAttemptAt < backoffMs) {
        return entry; // still in backoff window
      }
      // Reset to idle for a fresh attempt; preserve attemptCount so the
      // next failure backoff is longer.
      entry.status = "idle";
    }
    entry.status = "loading";
    // Phase 30 B2 Candidate C foundation: remember the URL the bytes were
    // decoded from so a manifest hash change can invalidate the cache.
    const resolvedUrlAtDecode =
      window.TT_BEAMER_RUNTIME_ASSET_MANIFEST?.resolveAssetUrlWithHash?.(path) ?? path;
    entry.decodedFromUrl = resolvedUrlAtDecode;
    entry.promise = decodeGifPlaybackFrames(path, entry)
      .catch((error) => {
        ctx.logRender.warn("gif_decode_failed", {
          event: "gif-decode-failed",
          boardId: ctx.state.boardId,
          path,
          error: String(error?.message || error),
        });
        entry.status = "fallback";
        entry.error = error;
        entry.lastFailureAt = Date.now();
        entry.failureAttemptCount = (entry.failureAttemptCount || 0) + 1;
        _gifProbe("decode-fail", { path, error: String(error?.message || error) });
        _gifProbe("status-fallback", { path, attempts: entry.failureAttemptCount });
      })
      .finally(() => {
        entry.promise = null;
      });
    return entry;
  }

  // Phase 30 B2 h10: shared playback canvas per cache entry. The parser
  // path stores frames as ImageData (CPU pixel buffers); the draw loop
  // needs a drawImage-compatible source. We allocate ONE 2D canvas per
  // GIF and putImageData on demand when the cursor advances to a new
  // frame index. Reduces the GPU-texture footprint from N-frames-per-GIF
  // (e.g. 150 for slime) to 1, which is what eliminated the
  // CONTEXT_LOST_WEBGL on Pi VC4 mid-decode.
  function _ensurePlaybackCanvas(entry) {
    if (entry._playbackCanvas) return entry._playbackCanvas;
    const w = entry.frameWidth || entry.frames[0]?.imageData?.width || 0;
    const h = entry.frameHeight || entry.frames[0]?.imageData?.height || 0;
    if (w <= 0 || h <= 0) return null;
    try {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      // Phase 30 B2 h12: GPU-backed playback canvas (default — no
      // willReadFrequently hint). h10's willReadFrequently:true
      // forced the canvas onto Chromium's CPU/software pipeline,
      // which made every per-frame `drawImage(playbackCanvas, …)`
      // onto the GPU-backed fx-canvas a CPU→GPU memcpy of the full
      // frame (~4-8 MB, ~30 ms on Pi VC4 PER active GIF). The
      // shared-canvas-per-GIF approach already addresses the
      // GPU-pressure concern (1 canvas vs 150) — willReadFrequently
      // was both unnecessary AND a major fps regression. Without it
      // putImageData costs more (CPU→GPU upload on frame change,
      // ~5 ms) but only fires when the cursor advances (typically
      // ≤30 Hz), while drawImage runs at full rAF rate (~60 Hz)
      // and is now a GPU→GPU blit.
      const cctx = c.getContext("2d");
      if (!cctx) return null;
      entry._playbackCanvas = c;
      entry._playbackCanvasCtx = cctx;
      entry._playbackCanvasFrameIndex = -1;
      return c;
    } catch (_) {
      return null;
    }
  }

  function _resolveFrameIndex(entry, elapsedSeconds, playbackMode = "loop", playbackDirection = "forward", playbackPhase = "") {
    const totalDurationMs = Math.max(16, entry.totalDurationMs || 0);
    // Phase 58 Wave 3.7p: playbackPhase support for room gifs (the gif
    // equivalent of the mp4 src-swap to /api/animation-reverse). The
    // phase is the play-then-freeze state machine field flipped by the
    // dispatch-side re-trigger logic (runtime-room-dispatch.js). When a
    // phase is supplied it OVERRIDES the static playbackDirection —
    // mirrors the mp4 path where the direction is purely a function of
    // the phase. Frozen phases clamp to a constant frame index with
    // zero per-frame timeline work (the shared playback canvas below
    // already short-circuits on an unchanged index).
    if (playbackPhase === "frozen-last") return entry.frames.length - 1;
    if (playbackPhase === "frozen-first") return 0;
    const effectiveDirection = playbackPhase === "reverse"
      ? "reverse"
      : (playbackPhase === "forward" ? "forward" : playbackDirection);
    const rawCursorMs = (Number(elapsedSeconds) || 0) * 1000;
    // Phase 58 Wave 2.5: reverse direction maps the cursor onto a
    // mirrored timeline. For loop+reverse: cursor walks from end to
    // start, wraps at 0. For non-loop+reverse: cursor starts at end
    // and walks toward start, clamps at 0 (first frame).
    const directedCursorMs = effectiveDirection === "reverse"
      ? Math.max(0, totalDurationMs - 1) - rawCursorMs
      : rawCursorMs;
    let cursorMs;
    if (playbackMode === "boomerang") {
      // Ping-pong the cursor across [0, 2 * totalDurationMs); second
      // half mirrors back so the same frame-walk produces reverse.
      const period = Math.max(2, 2 * totalDurationMs);
      const pos = ((directedCursorMs % period) + period) % period;
      cursorMs = pos < totalDurationMs ? pos : (period - 1 - pos);
    } else if (playbackMode === "play-once-disappear" || playbackMode === "play-then-freeze") {
      cursorMs = Math.min(Math.max(0, directedCursorMs), totalDurationMs - 1);
    } else {
      cursorMs = ((directedCursorMs % totalDurationMs) + totalDurationMs) % totalDurationMs;
    }
    for (let i = 0; i < entry.frames.length; i += 1) {
      const frame = entry.frames[i];
      if (cursorMs < frame.durationMs) return i;
      cursorMs -= frame.durationMs;
    }
    return entry.frames.length - 1;
  }

  // Phase 58 Wave 2.5: expose total duration so the draw-loop can
  // detect play-once-disappear EOS for gif animations.
  function getGifPlaybackTotalDurationSec(path) {
    const entry = ensureGifPlaybackReady(path);
    if (!entry || entry.status !== "ready" || entry.frames.length === 0) return 0;
    return Math.max(0, (Number(entry.totalDurationMs) || 0) / 1000);
  }

  function getGifPlaybackFrame(path, elapsedSeconds, playbackMode = "loop", playbackDirection = "forward", playbackPhase = "", compact = false) {
    const entry = ensureGifPlaybackReady(path);
    if (!entry || entry.status !== "ready" || entry.frames.length === 0) {
      _gifProbe("trigger-null", { path, status: entry?.status || "missing" });
      return null;
    }
    const frameIdx = _resolveFrameIndex(entry, elapsedSeconds, playbackMode, playbackDirection, playbackPhase);
    const frame = entry.frames[frameIdx];
    if (!frame) return null;
    // ImageDecoder fast-path (dashboard) or baked ImageBitmap (SSR) stores `bitmap`.
    // When `compact` is requested (multi-room breakup fires), prefer a pre-warmed
    // anti-aliased compact canvas so downscaling large GIFs into small rooms stays smooth.
    if (compact && entry.compactFrames?.has(frameIdx)) return entry.compactFrames.get(frameIdx);
    if (frame.bitmap) return frame.bitmap;
    // Parser path (always on /output/, fallback elsewhere) stores
    // ImageData. Lazily blit into the shared playback canvas.
    if (frame.imageData) {
      const canvas = _ensurePlaybackCanvas(entry);
      if (!canvas) return null;
      if (entry._playbackCanvasFrameIndex !== frameIdx) {
        try {
          entry._playbackCanvasCtx.putImageData(frame.imageData, 0, 0);
          entry._playbackCanvasFrameIndex = frameIdx;
        } catch (_) {
          return null;
        }
      }
      if (compact) {
        // Multi-room effects sample different phases of the same GIF. Keep small
        // drawable frames so switching phases does not upload the full GIF per room.
        const sampled = document.createElement("canvas");
        const scale = Math.min(1, 160 / Math.max(canvas.width, canvas.height));
        sampled.width = Math.max(1, Math.round(canvas.width * scale));
        sampled.height = Math.max(1, Math.round(canvas.height * scale));
        const sampledCtx = sampled.getContext("2d");
        if (sampledCtx) {
          sampledCtx.drawImage(canvas, 0, 0, sampled.width, sampled.height);
          const frames = entry.compactFrames ??= new Map();
          const cap = Math.max(128, entry.frames.length);
          if (frames.size >= cap) frames.delete(frames.keys().next().value);
          frames.set(frameIdx, sampled);
          return sampled;
        }
      }
      return canvas;
    }
    return null;
  }

  function resolveRoomGifRenderConfig(type, age, intensity, options = {}) {
    const gifPath = options.gifAssetPath ?? ctx.ROOM_GIF_ANIMATION_ASSETS[type];
    const timelineAge = Number(options.gifTimelineAgeSec ?? age) || 0;
    const playbackSpeed = ctx.clampGifPlaybackSpeed(options.gifPlaybackSpeed ?? 1);
    return {
      // Phase 58 Wave 3.7p: options.playbackPhase (room gifs with
      // playbackMode="play-then-freeze" only) overrides the static
      // direction; empty string keeps legacy direction-driven behavior
      // for inside/outside gif usages and non-phase modes.
      frame: getGifPlaybackFrame(gifPath, timelineAge * playbackSpeed, options.playbackMode || "loop",
        options.playbackDirection || "forward", options.playbackPhase || "", options.compactFrame === true),
      opacity: ctx.clampRoomOpacity(options.opacity ?? intensity),
    };
  }

  // Phase 30 B2 Candidate A: serialized warm queue on /output/. Without
  // this, warmRoomGifAssets({reason: "startup"}) on Test-Board Nemesis
  // Lockdown Board A fired N concurrent ImageDecoder decodes (incl. the
  // 22 MB slime.gif), overwhelming Pi memory + decode slots. Some
  // decodes threw mid-stream; the parser fallback also failed under the
  // same pressure → entries ended up in `status="fallback"` with empty
  // frames. With Candidate B (fallback-retry) those would eventually
  // succeed, but serializing the queue avoids the failure in the first
  // place AND lets the retry-loop run with calm GPU memory state.
  let _outputWarmQueue = Promise.resolve();
  // Phase 30 Plan 30-04 T12: bumped 5000 → 30000. Pi VC4 parser
  // path takes 12-15 s for slime.gif (150 frames × 512×288 each
  // after T7 downsample). The original 5 s timeout fired during
  // decode, marked the entry "fallback", returned trigger-null,
  // then the actual decode resolved and flipped status="ready".
  // User-visible UX: animations "disappear and reappear" during
  // boot ("trying multiple modes"). 30 s easily covers parser
  // worst case; on the rare actual stall the queue still moves
  // on. Probe-tag "warm-timeout" is now exceptional, not routine.
  //
  // h8 hotfix (2026-05-06): REVERT Plan-05 environment gate. User
  // reports GIF "not starting" reliably on /output/ (with stream from
  // SSR tab). The 5s timeout was too tight for the SSR tab's same
  // canvas-heavy parser path that needs ~12-15s on slime.gif. Restoring
  // Phase-30 closure state: 30s timeout for any final-output role
  // (Pi-direct or SSR-server), 5s for dashboard.
  const WARM_DECODE_TIMEOUT_MS = 30000;
  function _enqueueOutputWarm(path) {
    _outputWarmQueue = _outputWarmQueue
      .then(async () => {
        const entry = ensureGifPlaybackReady(path);
        // Wait for the in-flight decode promise to settle (or null/sync
        // entries that don't have one — pass-through immediately).
        if (!entry || !entry.promise || typeof entry.promise.then !== "function") {
          return;
        }
        // Phase 30 B2 h8: per-decode timeout. Pi VC4 + large GIFs (e.g.
        // slime.gif 22 MB) can stall mid-decode; without a timeout the
        // serialized queue blocks indefinitely and subsequent GIFs never
        // warm. With timeout: stalled decode is abandoned, entry marked
        // "fallback" (so trigger-time retry via Candidate B), queue
        // continues. Worst case: a stalled GIF won't appear at first
        // trigger but the next trigger (after backoff) retries and may
        // succeed.
        let timer;
        try {
          const timeoutPromise = new Promise((resolve) => {
            timer = setTimeout(() => {
              if (entry.status === "loading") {
                entry.status = "fallback";
                entry.error = new Error("warm_decode_timeout");
                entry.lastFailureAt = Date.now();
                entry.failureAttemptCount = (entry.failureAttemptCount || 0) + 1;
                ctx.logRender?.warn?.("gif_warm_decode_timeout", {
                  event: "gif-warm-decode-timeout",
                  path,
                  timeoutMs: WARM_DECODE_TIMEOUT_MS,
                });
                _gifProbe("warm-timeout", { path, timeoutMs: WARM_DECODE_TIMEOUT_MS });
              }
              resolve();
            }, WARM_DECODE_TIMEOUT_MS);
          });
          await Promise.race([entry.promise.catch(() => undefined), timeoutPromise]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      })
      .then(() => new Promise((resolve) => setTimeout(resolve, 200)))
      .catch(() => undefined);
  }

  // Phase 58-w3.8k: staggered idle warm queue for non-final roles
  // (dashboard / editor preview). The previous per-call
  // requestIdleCallback fired ALL pending warms inside the same idle
  // period — N concurrent ImageDecoder decodes (thundering herd) the
  // moment prewarm actually started covering board definitions. This
  // chain decodes one asset at a time, each waiting for its own idle
  // slot first, so prewarming stays invisible to the UI thread.
  let _idleWarmQueue = Promise.resolve();
  function _enqueueIdleWarm(path) {
    _idleWarmQueue = _idleWarmQueue
      .then(() => new Promise((resolve) => {
        if (typeof window.requestIdleCallback === "function") {
          window.requestIdleCallback(() => resolve(), { timeout: 1000 });
        } else {
          setTimeout(resolve, 50);
        }
      }))
      .then(async () => {
        const entry = ensureGifPlaybackReady(path);
        if (entry && entry.promise && typeof entry.promise.then === "function") {
          await entry.promise.catch(() => undefined);
        }
      })
      .catch(() => undefined);
  }

  function warmCompactGifFrames(path) {
    if (!path) return;
    const entry = ensureGifPlaybackReady(path);
    if (!entry || entry._compactWarming) return;
    const startWarm = () => {
      if (entry.status !== "ready" || !entry.frames.length || (!entry.frames[0]?.bitmap && !entry.frames[0]?.imageData)) return;
      const frames = entry.compactFrames ??= new Map();
      if (frames.size >= entry.frames.length) return;
      entry._compactWarming = true;
      let idx = 0;
      const step = () => {
        if (entry.status !== "ready") {
          entry._compactWarming = false;
          return;
        }
        const firstBmp = entry.frames[0]?.bitmap;
        const canvas = firstBmp ? null : _ensurePlaybackCanvas(entry);
        const srcW = firstBmp ? (firstBmp.width || entry.frameWidth || 0) : (canvas?.width || 0);
        const srcH = firstBmp ? (firstBmp.height || entry.frameHeight || 0) : (canvas?.height || 0);
        if (srcW <= 0 || srcH <= 0) {
          entry._compactWarming = false;
          return;
        }
        const scale = Math.min(1, 128 / Math.max(srcW, srcH));
        if (scale >= 1 && firstBmp) {
          entry._compactWarming = false;
          return;
        }
        const sw = Math.max(1, Math.round(srcW * scale));
        const sh = Math.max(1, Math.round(srcH * scale));
        let built = 0;
        while (idx < entry.frames.length && built < 4) {
          const i = idx++;
          if (frames.has(i)) continue;
          const f = entry.frames[i];
          if (!f?.bitmap && !f?.imageData) continue;
          try {
            let source = f.bitmap;
            if (!source) {
              if (entry._playbackCanvasFrameIndex !== i) {
                entry._playbackCanvasCtx.putImageData(f.imageData, 0, 0);
                entry._playbackCanvasFrameIndex = i;
              }
              source = canvas;
            }
            const sampled = document.createElement("canvas");
            sampled.width = sw;
            sampled.height = sh;
            const sctx = sampled.getContext("2d");
            if (sctx) {
              sctx.imageSmoothingEnabled = true;
              sctx.imageSmoothingQuality = "high";
              sctx.drawImage(source, 0, 0, sw, sh);
              frames.set(i, sampled);
              built += 1;
            }
          } catch (_) {
            break;
          }
        }
        if (idx < entry.frames.length) {
          if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(step, { timeout: 250 });
          else setTimeout(step, 16);
        } else {
          entry._compactWarming = false;
        }
      };
      if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(step, { timeout: 250 });
      else setTimeout(step, 16);
    };
    if (entry.status === "ready") startWarm();
    else if (entry.promise && typeof entry.promise.then === "function") {
      void entry.promise.then(startWarm).catch(() => {});
    }
  }

  function warmGifAssetPath(path, { reason = "runtime" } = {}) {
    if (!path) {
      return;
    }
    // /output/ on a Raspberry Pi reliably starves requestIdleCallback —
    // the page is busy decoding board image, mp4s, gifs, and starting
    // the WebSocket; the idle queue may not fire for seconds. That made
    // GIFs intermittently fail to play because the lazy on-demand decode
    // path inside getGifPlaybackFrame couldn't catch up before short
    // animations finished. On the final-output role we always warm
    // immediately. Dashboard keeps the idle deferral.
    const isFinalOutput = ctx.outputRole === ctx.OUTPUT_ROLE_FINAL;
    if (!isFinalOutput && reason !== "trigger") {
      // Phase 58-w3.8k: dedupe — repeated warm calls for an already
      // decoded / in-flight / already-queued path are no-ops, so the
      // live-sync snapshot hook can call warmBoardGifDefinitions on
      // every apply without queue churn.
      const entry = getGifPlaybackCacheEntry(path);
      if (!entry || entry.status === "ready" || entry.status === "loading" || entry._warmQueued) {
        return;
      }
      entry._warmQueued = true;
      _enqueueIdleWarm(path);
      _idleWarmQueue = _idleWarmQueue.then(() => { entry._warmQueued = false; });
      return;
    }
    // Phase 30 B2 Candidate A: on /output/, serialize warmup whenever
    // it is NOT a user-trigger event. This covers all three call sites
    // that exert N-concurrent-decode pressure on Pi /output/:
    //   - reason="startup": initial /output/ boot warmup
    //   - reason="board-switch": runtime-board-switch.js:117 invocation
    //   - reason="runtime"/other: live-sync runtime defaults reapply
    // Trigger-reason warms (user explicitly triggered an animation) bypass
    // the queue — they need to start ASAP and are by nature one-shot
    // (no concurrent-decode pressure).
    if (isFinalOutput && reason !== "trigger") {
      // Phase 58-w3.8k: same dedupe as the idle queue above — the
      // live-sync snapshot hook re-warms the active board's definitions
      // on every snapshot apply; without this each apply would append
      // a redundant queue link (incl. its 200 ms settle delay).
      const entry = getGifPlaybackCacheEntry(path);
      if (!entry || entry.status === "ready" || entry.status === "loading" || entry._warmQueued) {
        return;
      }
      entry._warmQueued = true;
      _enqueueOutputWarm(path);
      _outputWarmQueue = _outputWarmQueue.then(() => { entry._warmQueued = false; });
      return;
    }
    ensureGifPlaybackReady(path);
  }

  function warmRoomGifAssets({ reason = "runtime" } = {}) {
    if (typeof ctx.getBoards === "function" && ctx.getBoards().length === 0) {
      return;
    }
    for (const assetPath of Object.values(ctx.ROOM_GIF_ANIMATION_ASSETS)) {
      warmGifAssetPath(assetPath, { reason });
    }
    // Also warm every per-board GIF definition currently in state.
    // ROOM_GIF_ANIMATION_ASSETS is the static fallback map; each board
    // can also have custom GIF animations defined in its roomFx
    // profile. Without warming those here, a GIF triggered from
    // dashboard for a board not yet rendered on /output/ would land in
    // the lazy-decode path where Pi timing makes frames intermittently
    // unavailable.
    if (typeof ctx.getBoards === "function") {
      try {
        // Phase 58-w3.8k: scope by role. The projector (final-output /
        // SSR tab) warms EVERY board's definitions — a board switch
        // mid-session must never cold-decode on the render host (the
        // measured ~3.5 s rAF stall froze the projected stream).
        // Dashboards warm only the ACTIVE board: the ImageDecoder fast
        // path stores full-resolution per-frame bitmaps (no 256 px cap),
        // so warming all boards' large GIFs would cost hundreds of MB
        // per dashboard client for boards it may never show. Board
        // switches re-run this warm via runtime-board-switch.js.
        const warmAllBoards = ctx.outputRole === ctx.OUTPUT_ROLE_FINAL;
        for (const board of ctx.getBoards()) {
          if (!warmAllBoards && board.id !== ctx.state?.boardId) {
            continue;
          }
          warmBoardGifDefinitions(board.id, { reason });
        }
      } catch {
        // never let warmup throw — render path is more important
      }
    }
  }

  // Phase 58-w3.8k: warm every GIF asset referenced by ONE board's
  // room-animation definitions. Called by warmRoomGifAssets (startup /
  // board-switch) and by the live-sync snapshot apply (live-hello and
  // board activation on the projector role, where the CONTROL-gated
  // syncRuntimePanelsFromState → switchBoard path never runs). Cheap
  // to call repeatedly: warmGifAssetPath dedupes via cache status +
  // _warmQueued, so steady-state snapshot applies are no-ops.
  function warmBoardGifDefinitions(boardId, { reason = "board-activate" } = {}) {
    if (!boardId) {
      return;
    }
    try {
      const profile = ctx.state?.roomFxByBoard?.[boardId];
      const animations = Array.isArray(profile?.animations) ? profile.animations : [];
      for (const def of animations) {
        if (def?.assetType === "gif" && typeof def.assetRef === "string" && def.assetRef) {
          warmGifAssetPath(def.assetRef, { reason });
        }
      }
      for (const def of ctx.state?.insideFxByBoard?.[boardId]?.animations ?? []) {
        const path = def?.sequence?.fireGif;
        if (
          typeof path === "string"
          && !path.includes("..")
          && path.toLowerCase().endsWith(".gif")
          && (path.startsWith("/resources/animations/") || /^\/extensions\/[a-z0-9][a-z0-9-]{0,63}\//i.test(path))
        ) {
          warmGifAssetPath(path, { reason });
        }
      }
    } catch {
      // never let warmup throw — render path is more important
    }
  }

  /**
   * Phase 30 B2 Candidate C: invalidate the in-memory cache entry for a
   * given path so the next ensureGifPlaybackReady call re-decodes from
   * the freshly-uploaded bytes. Symmetric to the MP4 path at
   * runtime-outside-mp4.js:75-94 which already does this for <video>.src.
   *
   * Caller passes the new resolved URL (with `?v=<hash>`); we compare to
   * the entry's recorded `decodedFromUrl`. On mismatch we reset the entry
   * so the next ensureGifPlaybackReady triggers a fresh decode.
   */
  function invalidateGifCacheForPath(path) {
    const entry = getGifPlaybackCacheEntry(path);
    if (!entry) {
      return false;
    }
    const desiredUrl =
      window.TT_BEAMER_RUNTIME_ASSET_MANIFEST?.resolveAssetUrlWithHash?.(path) ?? path;
    if (entry.decodedFromUrl && entry.decodedFromUrl === desiredUrl) {
      return false; // bytes match; no invalidation needed
    }
    // Mismatch (or never decoded) → reset entry so next ensureGifPlaybackReady
    // re-decodes. Preserve the cache slot itself; downstream getGifPlaybackFrame
    // will return null while status is "idle" / "loading" — same as a fresh
    // unwarmed entry.
    entry.status = "idle";
    entry.frames = [];
    entry.totalDurationMs = 0;
    entry.error = null;
    entry.decodedFromUrl = null;
    entry.lastFailureAt = 0;
    entry.failureAttemptCount = 0;
    // Phase 30 B2 h10: drop the shared playback canvas so the next
    // decode allocates one sized to the new GIF (asset re-upload may
    // change dimensions).
    entry._playbackCanvas = null;
    entry._playbackCanvasCtx = null;
    entry._playbackCanvasFrameIndex = -1;
    entry.compactFrames?.clear?.();
    entry.compactFrames = null;
    entry._compactWarming = false;
    entry.frameWidth = 0;
    entry.frameHeight = 0;
    return true;
  }

  window.TT_BEAMER_RUNTIME_GIF_PLAYBACK = {
    init,
    getGifPlaybackCacheEntry,
    ensureGifPlaybackReady,
    getGifPlaybackFrame,
    getGifPlaybackTotalDurationSec,
    resolveRoomGifRenderConfig,
    warmGifAssetPath,
    warmCompactGifFrames,
    warmRoomGifAssets,
    warmBoardGifDefinitions,
    invalidateGifCacheForPath,
  };

  // Phase-31 h17: keep `__TT_BEAMER_GIF_CACHE_COUNTS__` fresh on a
  // 500ms tick so the SSR publisher's 1s stats poller always sees a
  // recent snapshot. Cheaper than threading the refresh into every
  // entry mutation site.
  if (typeof setInterval === "function") {
    setInterval(_refreshGifCacheCountsGlobal, 500);
    _refreshGifCacheCountsGlobal();
  }
})();
