// draw loop module.
//
// Owns the top-level rAF draw loop and every function it calls:
//   - draw(now) + rAF self-reschedule
//   - pruneFinishedAnimations(now)
//   - drawOutsideFxLayer(now)
//   - drawAnimation / drawAnimationSafely
//   - drawRoomComposition
//   - drawInsideGlobalVisual
//
// Dependencies injected via ctx (very large surface — the draw loop
// reads state + DOM + dozens of runtime helpers). The module also
// holds its own `lastListRenderAt` module-private state since the
// throttled list re-render is a pure presentation concern.
(() => {
  let ctx = null;
  let objectCanvas;
  let objectCanvasDirty = false;
  let paintedObjects = false;
  let objectViewport;
  let lastListRenderAt = 0;
  let frameIntervalMs = 0;
  let nextRenderAt = 0;
  let pausedPresentationId;
  let outsideClock;
  let hyperspaceWarmup;
  let shipBreakupWarmup;
  const flickerColorBlendByKey = new Map();

  function init(dependencies) {
    ctx = dependencies;
    window.TT_BEAMER_RUNTIME_DRAW_LOOP_CLUSTER_PADS.init({
      ctx: dependencies,
      drawRoomComposition,
    });
  }

  function queueHyperspaceWarmup(boardId, canvas) {
    const profile = ctx.state.insideFxByBoard?.[boardId];
    if (!profile || !ctx.warmHyperspace || !canvas.width || !canvas.height) return;
    const { width, height } = canvas;
    const previous = hyperspaceWarmup;
    if (previous?.boardId === boardId && previous.width === width && previous.height === height &&
        (previous.hasJump || previous.profile === profile)) return;
    const hasJump = profile.animations?.some(definition => definition.assetType === "coded" &&
      definition.assetRef === "hyperspace-jump");
    const request = { profile, boardId, width, height, hasJump };
    hyperspaceWarmup = request;
    if (!hasJump) return;
    const warm = () => {
      if (hyperspaceWarmup !== request || ctx.state.boardId !== boardId ||
          canvas.width !== width || canvas.height !== height) return;
      ctx.warmHyperspace(boardId, ctx.getInsideRegionMetrics(boardId));
    };
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(warm, { timeout: 1500 });
    else window.setTimeout(warm, 0);
  }

  function queueShipBreakupWarmup(boardId, canvas) {
    const profile = ctx.state.insideFxByBoard?.[boardId];
    if (!profile || !ctx.warmShipBreakup || !canvas.width || !canvas.height) return;
    const previous = shipBreakupWarmup;
    if (previous?.boardId === boardId && (previous.hasBreakup || previous.profile === profile)) return;
    const hasBreakup = profile.animations?.some(definition => definition.assetType === "coded" &&
      definition.assetRef === "ship-breakup");
    const request = { profile, boardId, hasBreakup };
    shipBreakupWarmup = request;
    if (!hasBreakup) return;
    const warm = () => {
      if (shipBreakupWarmup !== request || ctx.state.boardId !== boardId) return;
      ctx.warmShipBreakup(boardId, profile);
    };
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(warm, { timeout: 1500 });
    else window.setTimeout(warm, 0);
  }

  // Compute the effective draw rect for a room mp4/gif
  // asset. Falls back to the polygon bounding box when the
  // definition says "stretch to polygon" (default). Otherwise uses
  // the per-definition width/height/offset scales relative to the
  // polygon, plus a rotation applied around the result's center.
  // Returns { centerX, centerY, w, h, rotationRad }.
  function resolveRoomAssetDrawRect(animation, roomMetrics) {
    const definition = ctx.getRoomAnimationDefinitionById(animation.type, animation.boardId);
    const stretch = (animation.stretchToPolygon !== undefined ? animation.stretchToPolygon : definition?.stretchToPolygon) !== false;
    const widthScale = stretch ? 1 : (Number(animation.widthScale ?? definition?.widthScale) || 1);
    const heightScale = stretch ? 1 : (Number(animation.heightScale ?? definition?.heightScale) || 1);
    const offsetXScale = stretch ? 0 : (Number(animation.offsetXScale ?? definition?.offsetXScale) || 0);
    const offsetYScale = stretch ? 0 : (Number(animation.offsetYScale ?? definition?.offsetYScale) || 0);
    const rotationDeg = Number(animation.rotationDeg ?? definition?.rotationDeg) || 0;
    const baseCenterX = roomMetrics.minX + roomMetrics.width / 2;
    const baseCenterY = roomMetrics.minY + roomMetrics.height / 2;
    return {
      centerX: baseCenterX + offsetXScale * roomMetrics.width,
      centerY: baseCenterY + offsetYScale * roomMetrics.height,
      w: roomMetrics.width * widthScale,
      h: roomMetrics.height * heightScale,
      rotationRad: rotationDeg * Math.PI / 180,
    };
  }

  function drawRoomAssetImage(c, source, rect) {
    c.save();
    c.translate(rect.centerX, rect.centerY);
    if (rect.rotationRad !== 0) {
      c.rotate(rect.rotationRad);
    }
    c.drawImage(source, -rect.w / 2, -rect.h / 2, rect.w, rect.h);
    c.restore();
  }

  // Phase 58 Wave 3.8n: inside-animation transform draw rect (1:1 with
  // resolveRoomAssetDrawRect, but metered against the FULL projection
  // canvas instead of a room polygon bbox — inside animations span the
  // whole inside Play Area). With stretch=true (default) + rotation 0
  // this yields exactly the legacy fullscreen draw (centerX/Y = W/2,H/2;
  // w/h = W,H → drawImage at 0,0,W,H), so existing inside animations are
  // pixel-identical. Prefers the running INSTANCE's transform (so live-
  // editor edits show immediately) and falls back to the definition.
  function resolveInsideAssetDrawRect(animation, definition) {
    const W = ctx.canvas.width;
    const H = ctx.canvas.height;
    const stretch = (animation?.stretchToPolygon !== undefined
      ? animation.stretchToPolygon
      : definition?.stretchToPolygon) !== false;
    const widthScale = stretch ? 1 : (Number(animation?.widthScale ?? definition?.widthScale) || 1);
    const heightScale = stretch ? 1 : (Number(animation?.heightScale ?? definition?.heightScale) || 1);
    const offsetXScale = stretch ? 0 : (Number(animation?.offsetXScale ?? definition?.offsetXScale) || 0);
    const offsetYScale = stretch ? 0 : (Number(animation?.offsetYScale ?? definition?.offsetYScale) || 0);
    const rotationDeg = Number(animation?.rotationDeg ?? definition?.rotationDeg) || 0;
    return {
      centerX: W / 2 + offsetXScale * W,
      centerY: H / 2 + offsetYScale * H,
      w: W * widthScale,
      h: H * heightScale,
      rotationRad: rotationDeg * Math.PI / 180,
    };
  }

  function drawRoomComposition(animation, age, room, roomMetrics, fadeMul = 1, c = ctx.canvasCtx) {
    const qualityScale = ctx.getRuntimeQualityScale();
    const assetType = ctx.normalizeRoomAssetType(animation.roomAssetType);
    const assetRef = ctx.normalizeRoomAssetRefForType(assetType, animation.roomAssetRef, "");
    let opacity = ctx.clampRoomOpacity(animation.opacity);
    const check = animation.cameraVisibilityCheck;
    if (Number.isFinite(check?.opacity) && Number.isFinite(check?.from) && Number.isFinite(check?.until)) {
      const now = Date.now();
      const blend = Math.max(0, Math.min(1, (now - check.from) / 300, (check.until - now) / 300));
      opacity -= Math.max(0, opacity - ctx.clampRoomOpacity(check.opacity)) * blend;
    }
    if (assetType === "gif") {
      const roomGifSpeed = ctx.clampRoomSpeed(animation.speed ?? animation.playbackSpeed ?? 1);
      // Phase 58 Wave 3.7p: room-gif playback phases. play-then-freeze
      // gifs run the same phase state machine as room mp4s — the
      // dispatch-side re-trigger flip (runtime-room-dispatch.js /
      // runtime-quick-mode.js) only touches the animation object, so it
      // already routes for gifs; the timeline below mirrors instead of
      // server-transcoding: reverse plays the frame cursor backwards
      // from the last frame, frozen-* clamp to a constant frame.
      const roomGifIsPlayThenFreeze = (animation.playbackMode || "loop") === "play-then-freeze";
      if (roomGifIsPlayThenFreeze) {
        ctx.maybeTransitionGifPlaybackPhase?.(animation, {
          totalDurationSec: ctx.getGifPlaybackTotalDurationSec?.(assetRef) || 0,
          elapsedScaledSec: age * roomGifSpeed,
        });
      }
      const gifRenderConfig = ctx.resolveRoomGifRenderConfig(animation.type, age, animation.intensity, {
        gifAssetPath: assetRef,
        gifTimelineAgeSec: age,
        gifPlaybackSpeed: roomGifSpeed,
        opacity,
        // Phase 58: room-gif honors per-animation playback mode + direction.
        playbackMode: animation.playbackMode || "loop",
        playbackDirection: animation.playbackDirection || "forward",
        // Phase 58 Wave 3.7p: phase overrides direction (mp4 parity);
        // empty for non-phase modes so loop/boomerang gifs keep the
        // pure direction-driven timeline.
        playbackPhase: roomGifIsPlayThenFreeze ? (animation.playbackPhase || "forward") : "",
      });
      // Phase 58 Wave 2.5: dispatch cleanup for room-gif when
      // play-once-disappear's cursor has passed the total duration.
      if (animation.playbackMode === "play-once-disappear") {
        const totalSec = ctx.getGifPlaybackTotalDurationSec?.(assetRef) || 0;
        const elapsedScaledSec = age * roomGifSpeed;
        ctx.maybeDispatchPlaybackCleanup?.(animation, { hasReachedEnd: totalSec > 0 && elapsedScaledSec >= totalSec });
      }
      if (gifRenderConfig.frame) {
        const rect = resolveRoomAssetDrawRect(animation, roomMetrics);
        c.save();
        // Phase 58-w3.9h: global fade multiplier on top of the gif opacity.
        c.globalAlpha = gifRenderConfig.opacity * fadeMul;
        drawRoomAssetImage(c, gifRenderConfig.frame, rect);
        c.restore();
      }
      return;
    }
    if (assetType === "mp4") {
      // Phase 58 Wave 3.6: cache video element by BASE assetRef (forward
      // URL) + instanceId. Phase transitions swap video.src in-place
      // via expectedSrcUrl so the fallback canvas + rVFC binding
      // survive (operator UAT 2026-06-05: disappear-on-retrigger fix).
      const roomMp4Phase = animation.playbackPhase || "forward";
      // Phase 58 Wave 3.7i (2026-06-05): frozen instances paint
      // EXCLUSIVELY from the fallback canvas — zero per-frame video
      // work. See the paint branch below for full rationale.
      const roomMp4IsFrozen = roomMp4Phase === "frozen-last" || roomMp4Phase === "frozen-first";
      // Phase 58 Wave 3.7k (2026-06-05): the pressure frame-skip no
      // longer bare-returns here. The canvas clears every rAF, so a
      // bare return leaves the room region TRANSPARENT for that frame
      // — under sustained pressure (level 2, stride 2) every PLAYING
      // room strobed at half the rAF rate on the SSR tab (operator's
      // /output/ flicker during multi-video playback; third occurrence
      // of the "bare return on a clearing canvas" class after the
      // strobo bug and the v1.2.15 frozen-room strobing, which only
      // exempted FROZEN rooms from this skip). The skip is now folded
      // into the drawNow gate below (`pressureSkipR`): a pressure-
      // skipped frame takes the existing fallback-blit branch — one
      // cheap canvas blit instead of full-res drawImage(video) +
      // capture — so the pressure relief is preserved but the region
      // always paints. Side effect (intentional): ensureRoomMp4Playback
      // / maybeWrapRoomMp4Loop / maybeTransitionPlaybackPhase now also
      // run on pressure-skipped frames — phase transitions and EOS
      // handling are cheap and must not be skipped under pressure.
      const roomMp4UseReverseUrl = roomMp4Phase === "reverse" || roomMp4Phase === "frozen-first";
      const roomMp4Direction = roomMp4UseReverseUrl ? "reverse" : "forward";
      const videoEntry = ctx.getRoomVideoElement(assetRef, {
        instanceId: animation.id,
        playbackMode: animation.playbackMode || "loop",
      });
      const video = videoEntry?.video;
      // Phase 58 Wave 3.7n: adaptive video quality. The desired src is
      // a single function of (direction, quality tier). Playing
      // instances follow the GLOBAL adaptive tier (downswitch to the
      // 480p proxy under sustained framedrops; ensureRoomMp4Playback
      // performs the position-preserving quality swap). FROZEN
      // instances are pinned to the tier already applied to their
      // element — swapping a frozen video would discard its decoded
      // freeze state for zero benefit; they adopt the current tier on
      // the next phase change.
      const roomMp4IsFrozenForTier = roomMp4IsFrozen && video;
      const roomMp4QualityTier = roomMp4IsFrozenForTier
        ? (ctx.getAppliedVideoQualityTier?.(video) || "full")
        : (ctx.getAdaptiveVideoQualityTier?.() || "full");
      const roomMp4ExpectedSrcUrl = ctx.resolveMp4AssetUrlForDirection?.(assetRef, roomMp4Direction, roomMp4QualityTier) || assetRef;
      if (video) {
        // Phase 50 (2026-05-25): manual-wrap loop machinery (mirrors
        // outside MP4) to eliminate the SSR-visible seam at video EOS.
        // Native <video loop> reset stalls for 1 capture frame, which
        // the dashboard's canvas re-paint hides but the SSR encoder
        // captures + inserts an I-frame for — producing a perceivable
        // hitch in /output/. ensureRoomMp4Playback puts the video into
        // manual-wrap mode (`loop=false`), maybeWrapRoomMp4Loop
        // preempts the EOS by seeking back early, and the fallback
        // canvas bridges the brief `seeking` window so SSR sees a
        // continuous frame stream.
        const playbackRate = Math.max(0.3, Math.min(2.5, Number(animation.speed) || 1));
        // Phase 58 Wave 3: for boomerang, pre-compute both forward
        // and reverse URLs so the ended handler can src-swap.
        const roomMp4IsBoomerang = (animation.playbackMode || "loop") === "boomerang";
        // Phase 58 Wave 3.7n: boomerang fwd/rev URLs carry the current
        // quality tier too, so the EOS ping-pong stays on-tier.
        const roomMp4Forward = roomMp4IsBoomerang ? ctx.resolveMp4AssetUrlForDirection?.(assetRef, "forward", roomMp4QualityTier) || assetRef : null;
        const roomMp4Reverse = roomMp4IsBoomerang ? ctx.resolveMp4AssetUrlForDirection?.(assetRef, "reverse", roomMp4QualityTier) : null;
        const playbackState = ctx.ensureRoomMp4Playback?.(video, {
          assetRef,
          expectedSrcUrl: roomMp4ExpectedSrcUrl,
          targetRate: playbackRate,
          // Phase 58: per-instance playback mode from the running
          // animation; controls whether maybeWrapRoomMp4Loop seeks back
          // at EOS (loop/boomerang) or lets the video freeze
          // (play-then-freeze, play-once-disappear).
          playbackMode: animation.playbackMode || "loop",
          boomerangForwardSrc: roomMp4Forward,
          boomerangReverseSrc: roomMp4Reverse,
          instanceId: animation?.id || '',
          playbackPhase: roomMp4Phase,
        });
        if (playbackState) {
          ctx.maybeWrapRoomMp4Loop?.(video, playbackState);
        }
        // Phase 58 Wave 2.5: cleanup-dispatch for play-once-disappear.
        // Checks video.ended each frame; on transition emits stop
        // exactly once (idempotent via animation._endedDispatched).
        ctx.maybeDispatchPlaybackCleanup?.(animation, { hasReachedEnd: Boolean(video.ended) });
        // Phase 58 Wave 3.7i: pass playbackState so the frozen
        // transition can pin the freeze frame onto the fallback canvas
        // at the exact moment the last decoded frame is still good.
        ctx.maybeTransitionPlaybackPhase?.(animation, video, playbackState);
        try {
          const rect = resolveRoomAssetDrawRect(animation, roomMetrics);
          c.save();
          // Phase 58-w3.9h: global fade multiplier on top of the mp4 opacity.
          c.globalAlpha = opacity * fadeMul;
          const isSeeking = video.seeking === true;
          const haveLiveFrame =
            !isSeeking
            && video.readyState >= 2
            && Number(video.videoWidth) > 0
            && Number(video.videoHeight) > 0;
          // Phase 57 (2026-06-01): tier-gate live paint to the mp4
          // source cadence (33/22/16 ms per tier) so we don't oversample
          // a 30fps mp4 at 60Hz rAF. Without the gate the decoder
          // sometimes hands back the same frame twice → operator-
          // reported "konstantes leichtes Stockeln" on snow.mp4 (the
          // universal stutter; mirrors the inside/outside fix). When
          // gated out, fall through to the existing fallback-source
          // replay so SSR capture still sees a fresh canvas op every
          // frame (Win32 capture budget preserved).
          // Phase 57 v1.1.5 (2026-06-02): rVFC-driven paint gate
          // (see inside-mp4 path comment for full rationale).
          // Phase 58 Wave 3.7h (2026-06-05): trust rVFC only while it
          // is DEMONSTRABLY delivering (fired within RVFC_FRESH_MS).
          // Firefox throttles rVFC for N concurrent off-DOM videos to
          // an irregular 3-13 fires/s → with the old bound-flag gate
          // the room replayed a frozen fallback between fires and
          // jumped forward on each fire = operator's flicker/blinking
          // (phase-58-bugB-flicker.md). When rVFC goes silent >150ms,
          // degrade to the proven tier time-gate; healthy rVFC
          // (Chromium/SSR) keeps the newFrame-only gate unchanged.
          const rvfcFreshR = Boolean(playbackState && ctx.isRvfcFresh?.(playbackState));
          const newFrameR = Boolean(playbackState && ctx.hasNewDecodedFrame(playbackState));
          // Phase 58 Wave 3.7k: pressure skip (see comment at the top
          // of the mp4 branch). When the skip strides this frame out,
          // suppress the LIVE paint only — the room then falls into the
          // fallback-blit branch below and still paints last good frame.
          const pressureSkipR = !roomMp4IsFrozen && ctx.shouldSkipRoomMp4Frame(animation);
          const drawNow = playbackState
            ? (!pressureSkipR && (newFrameR || (!rvfcFreshR && ctx.shouldDrawOutsideMp4Now(playbackState))))
            : true;
          let _diag58Outcome = null;
          if (roomMp4IsFrozen && playbackState && ctx.getRoomMp4FallbackSource) {
            // Phase 58 Wave 3.7i (2026-06-05): FROZEN paint mode. For a
            // video paused at EOS, rVFC stops firing → isRvfcFresh()
            // stays false forever → the Wave 3.7h gate painted the LIVE
            // <video> at time-gate cadence AND captured the fallback on
            // every such paint. That meant continuous full-res drawImage
            // work per frozen room (operator UAT 2026-06-05: "ein
            // einziges Bild zu zeigen sollte keine Last erzeugen"), and
            // on Firefox drawImage of an ENDED video can intermittently
            // yield a BLANK frame under load — which overwrote the good
            // fallback → the frozen-room flicker that spread across all
            // frozen rooms. Frozen instances now paint EXCLUSIVELY from
            // the fallback canvas: no drawImage(video), no per-frame
            // capture. The freeze frame was pinned at the phase
            // transition (maybeTransitionPlaybackPhase) / by the last
            // rVFC capture; the one-time capture below only covers a
            // fallback-less edge (fresh hydration mid-frozen).
            let frozenSrc = ctx.getRoomMp4FallbackSource(playbackState);
            if (!frozenSrc && haveLiveFrame) {
              ctx.captureRoomMp4FallbackFrame?.(playbackState, video);
              frozenSrc = ctx.getRoomMp4FallbackSource(playbackState);
            }
            if (frozenSrc) {
              // Phase 58 Wave 3.9f (2026-06-08, FROZEN FPS): blit a
              // pre-scaled ImageBitmap of the freeze frame (1:1, no
              // resample) instead of downscaling the full-res fallback
              // canvas every rAF. Firefox 2D-canvas downscale is ~100x
              // slower than Chromium's — the persistent ~5fps cost of a
              // FROZEN freeze-vid on the operator's dashboard. Falls back
              // to the full-res canvas for the 1-2 frames the bitmap is
              // building (no strobe). See getFrozenScaledBitmap.
              const frozenScaled = ctx.getFrozenScaledBitmap?.(playbackState, rect.w, rect.h);
              drawRoomAssetImage(c, frozenScaled || frozenSrc, rect);
              ctx.recordMp4PaintDiag?.(playbackState, "room-mp4", "fallback");
              _diag58Outcome = "frozen-fallback";
            } else if (haveLiveFrame) {
              // No fallback available at all — painting the live video
              // is strictly better than leaving the region unpainted.
              drawRoomAssetImage(c, video, rect);
              ctx.recordMp4PaintDiag?.(playbackState, "room-mp4", "live");
              _diag58Outcome = "frozen-live-last-resort";
            } else {
              ctx.recordMp4PaintDiag?.(playbackState, "room-mp4", "no-frame");
              _diag58Outcome = "no-frame";
            }
          } else if (haveLiveFrame && drawNow) {
            drawRoomAssetImage(c, video, rect);
            // Phase 58 Wave 3.7f (2026-06-05, FPS): only capture the
            // fallback frame here when rVFC is NOT driving captures.
            // _bindRoomMp4FrameCallback already captures the fallback
            // on every decoded frame (rVFC fire), so this per-live-paint
            // capture was a redundant full-frame drawImage to the
            // fallback canvas on every painted frame — with N concurrent
            // room videos that is N extra full-res blits per rAF, the
            // dominant cost behind the operator's "spürbarer FPS-Einbruch
            // bei vielen gleichzeitigen Videos". When rVFC is FRESH the
            // fallback stays fresh without this; when it isn't (browser
            // lacks requestVideoFrameCallback OR Firefox starves the
            // delivery — Phase 58 Wave 3.7h) the paint site must keep
            // the fallback current itself.
            if (playbackState && !rvfcFreshR && ctx.captureRoomMp4FallbackFrame) {
              ctx.captureRoomMp4FallbackFrame(playbackState, video);
            }
            if (playbackState) ctx.markMp4FramePainted(playbackState);
            ctx.recordMp4PaintDiag?.(playbackState, "room-mp4", "live");
            _diag58Outcome = "live";
          } else if (playbackState && ctx.getRoomMp4FallbackSource) {
            const src = ctx.getRoomMp4FallbackSource(playbackState);
            if (src) {
              drawRoomAssetImage(c, src, rect);
              ctx.recordMp4PaintDiag?.(playbackState, "room-mp4", haveLiveFrame ? "gated-out" : "fallback");
              _diag58Outcome = haveLiveFrame ? "gated-out" : "fallback";
            } else if (haveLiveFrame) {
              // Phase 57 v1.1.7 (2026-06-02): Bug A last-resort. Fallback
              // canvas not yet captured (first paint after lifecycle
              // change OR fallback init race). Use live <video> directly
              // — strictly better than leaving the region UNPAINTED
              // (main rAF's clearRect would bleed black through).
              drawRoomAssetImage(c, video, rect);
              if (ctx.captureRoomMp4FallbackFrame) {
                ctx.captureRoomMp4FallbackFrame(playbackState, video);
              }
              ctx.markMp4FramePainted(playbackState);
              ctx.recordMp4PaintDiag?.(playbackState, "room-mp4", "live");
              _diag58Outcome = "v117-last-resort";
            } else if (!isSeeking && Number(video.videoWidth) > 0 && video.readyState >= 1) {
              // Phase 58 Wave 3.7 (2026-06-05): extended last-resort for
              // concurrent-load race. With 4+ rooms triggering the same
              // mp4 simultaneously, readyState briefly drops below 2
              // before rVFC fires its first frame. During that window
              // both haveLiveFrame and fallback are false/null →
              // polygon was painting transparent → operator UAT
              // "wildes Flackern bei 4+ Animationen". Painting the live
              // <video> with readyState >= 1 is browser-defined as
              // safe (draws poster frame or no-ops); strictly better
              // than transparent.
              drawRoomAssetImage(c, video, rect);
              if (ctx.captureRoomMp4FallbackFrame) {
                ctx.captureRoomMp4FallbackFrame(playbackState, video);
              }
              ctx.recordMp4PaintDiag?.(playbackState, "room-mp4", "live");
              _diag58Outcome = "v127-last-resort";
            } else {
              ctx.recordMp4PaintDiag?.(playbackState, "room-mp4", "no-frame");
              _diag58Outcome = "no-frame";
            }
          } else {
            ctx.recordMp4PaintDiag?.(playbackState, "room-mp4", "no-frame");
            _diag58Outcome = "no-frame";
          }
          // Phase 58 diag: accumulate paint outcomes per instance per
          // 1000ms window. Logs a single summary line so the operator
          // can see if any rAF ticks resulted in "no-frame" during
          // the flicker window.
          if (window.TT_DEBUG_58 && playbackState) {
            const d = playbackState._tt58Diag || (playbackState._tt58Diag = {
              windowStartMs: performance.now(),
              counts: {},
            });
            d.counts[_diag58Outcome] = (d.counts[_diag58Outcome] || 0) + 1;
            const elapsedMs = performance.now() - d.windowStartMs;
            if (elapsedMs >= 1000) {
              console.warn("[58-diag] paint outcomes (1s)", {
                instanceId: animation.id,
                phase: animation.playbackPhase,
                ...d.counts,
                videoReady: video.readyState,
                ended: video.ended,
                paused: video.paused,
              });
              d.windowStartMs = performance.now();
              d.counts = {};
            }
          }
          c.restore();
        } catch {
          c.restore();
        }
      }
      return;
    }

    const effectType = ctx.resolveRoomCodedEffectType(assetRef || animation.type);
    const playbackSpeed = ctx.clampRoomSpeed(animation.speed ?? animation.playbackSpeed ?? 1);
    const isPowerEffect = effectType === "power-light" || effectType === "generator-status";
    const lightDefinition = effectType === "power-light" || effectType === "console-lighting"
      ? ctx.state.roomFxByBoard?.[animation.boardId ?? ctx.state.boardId]?.animations
        ?.find(definition => definition.id === animation.type) : undefined;
    const fadeAgeMs = isPowerEffect && animation.fadeOutStartedAtEpochMs > 0
      ? Math.max(0, Date.now() - animation.fadeOutStartedAtEpochMs) : 0;
    const fadeDurationMs = fadeAgeMs > 0
      ? window.TT_BEAMER_RUNTIME_ANIMATION_FADE.clampFadeDurationMs(animation.fadeDurationMs) : 1;
    // The caller has already applied speed. Workers and Slime Seep use
    // that timeline as-is to match the editor preview. Legacy effects
    // retain their speed curve so their gating and visuals stay in sync.
    const playbackAge = effectType === "city-workers" || effectType === "city-workers-lit" || effectType === "slime-seep"
      ? age
      : age * playbackSpeed;
    // Opt-in coded-effect ⇒ solid-color coupling. When any running
    // animation in this exact room resolves to a "breaking" coded
    // effect (hull-flicker or power-outage) AND its definition has
    // breaksSolidColor=true, the effect's off-gate overrides the
    // solid-color fill so the room actually goes dark instead of
    // just rendering on top of a lit surface.
    if (effectType === "solid-color") {
      const flickerGate = findActiveBreakingGate(animation.boardId, room?.id, "hull-flicker");
      if (flickerGate && ctx.isHullFlickerLampOff(flickerGate.age, flickerGate.speed, flickerGate.intensity, flickerGate.seed)) {
        return;
      }
      const outageGate = findActiveBreakingGate(animation.boardId, room?.id, "power-outage");
      if (outageGate && ctx.isPowerOutageLampOff(outageGate.age, outageGate.speed, outageGate.intensity, outageGate.seed)) {
        return;
      }
    }
    // When a "breaking" coded effect in this exact room has the
    // breaksSolidColor flag on AND a sibling solid-color animation
    // is running in the same room, the effect is delivered purely
    // by gating the solid-color fill on/off — the effect's own
    // overlay would double up on top of the lamp. Suppress the
    // effect visual in that case. In rooms without a solid-color
    // sibling, the effect draws normally (unchanged).
    const roomDef = ctx.getRoomAnimationDefinitionById(animation.type, animation.boardId);
    if (effectType === "hull-flicker" || effectType === "power-outage") {
      if (roomDef?.breaksSolidColor === true
          && roomHasSolidColorSibling(animation.boardId, room?.id)) {
        return;
      }
    }
    const inactiveColorAnimationId = animation.inactiveColorAnimationId !== undefined
      ? animation.inactiveColorAnimationId
      : roomDef?.inactiveColorAnimationId;
    const inactiveColorHex = animation.inactiveColorHex ?? roomDef?.inactiveColorHex;
    const inactiveColorTransitionMs = Math.max(
      0,
      Math.min(
        10000,
        Number(
          animation.inactiveColorTransitionMs !== undefined
            ? animation.inactiveColorTransitionMs
            : roomDef?.inactiveColorTransitionMs,
        ) || 0,
      ),
    );
    let flickerColorHex = null;
    let flickerColorBlend = 0;
    if (effectType === "hull-flicker"
        && typeof inactiveColorAnimationId === "string" && inactiveColorAnimationId
        && /^#[0-9a-f]{6}$/i.test(inactiveColorHex)) {
      const nowPerf = performance.now();
      const targetMix = roomHasActiveAnimationType(animation.boardId, room?.id, inactiveColorAnimationId, nowPerf) ? 0 : 1;
      const blendKey = `${animation.id ?? animation.type}:${room?.id ?? ""}`;
      let blendState = flickerColorBlendByKey.get(blendKey);
      if (!blendState) {
        blendState = { mix: targetMix, lastNow: nowPerf };
        if (flickerColorBlendByKey.size > 256) {
          flickerColorBlendByKey.delete(flickerColorBlendByKey.keys().next().value);
        }
        flickerColorBlendByKey.set(blendKey, blendState);
      } else {
        const dt = Math.max(0, Math.min(250, nowPerf - blendState.lastNow));
        blendState.lastNow = nowPerf;
        if (inactiveColorTransitionMs <= 0) {
          blendState.mix = targetMix;
        } else if (blendState.mix !== targetMix) {
          const step = dt / inactiveColorTransitionMs;
          blendState.mix = targetMix > blendState.mix
            ? Math.min(targetMix, blendState.mix + step)
            : Math.max(targetMix, blendState.mix - step);
        }
      }
      const m = blendState.mix;
      const eased = m * m * (3 - 2 * m);
      if (eased > 0.002) {
        flickerColorHex = inactiveColorHex;
        flickerColorBlend = eased;
      }
    }
    // Phase 58-w3.8g: hidden-source heat rooms can phase-lock their
    // pulse to the nearest visible heat source. The synced room's age
    // is REPLACED by the source instance's age (computed from the
    // source's epoch-hydrated startedAt + the source's own speed knob,
    // including heat's historical double speed application) so both
    // rooms evaluate the identical pulse curve f(age) — peaks align on
    // dashboard, /output and SSR alike.
    const heatSyncedAge = effectType === "heat"
      && animation.heatShowSource === false
      && animation.heatSyncNearestSource === true
      ? resolveHeatSyncPlaybackAge(animation, playbackAge)
      : playbackAge;
    ctx.drawEffectVisual(
      effectType,
      heatSyncedAge,
      animation.intensity,
      room,
      roomMetrics,
      {
        canvasContext: c,
        densityFactor: qualityScale,
        // Phase 58-w3.9h: global fade multiplier folded into the coded
        // effect's opacity (city-workers composes via its overall knob).
        opacity: opacity * fadeMul,
        gifAssetPath: assetRef || ctx.ROOM_GIF_ANIMATION_ASSETS[animation.type],
        gifTimelineAgeSec: age,
        gifPlaybackSpeed: playbackSpeed,
        roomAnimationType: animation.type,
        ...(fadeAgeMs > 0 && { shutdownProgress: fadeAgeMs / fadeDurationMs,
          shutdownElapsedSec: fadeAgeMs * ctx.state.animationSpeed * playbackSpeed ** 2 / 1000 }),
        slimeInstanceId: animation.id,
        flickerSeed: room?.id ? `${room.id}:${animation.id ?? ""}` : (animation.id ?? ""),
        colorHex: animation.colorHex,
        ...(flickerColorHex && { flickerColorHex, flickerColorBlend }),
        ...(lightDefinition && {
          consoleLights: lightDefinition.consoleLights,
          powerWarmupMinMs: lightDefinition.powerWarmupMinMs,
          powerWarmupMaxMs: lightDefinition.powerWarmupMaxMs,
        }),
        // Phase 58-w3.8g: heat source-visibility option (default ON
        // when the instance predates the field).
        heatShowSource: animation.heatShowSource !== false,
        // Phase 58-w3.8i: merged city-workers options. workerStyle
        // falls back to the RAW asset ref for pre-merge snapshot
        // instances saved under the "city-workers-lit" key (the alias
        // resolves effectType to "city-workers", so the lit look must
        // be recovered from the un-normalized ref). workerCount stays
        // null for those instances → legacy intensity-derived count.
        workerStyle: animation.workerStyle === "lit" || animation.workerStyle === "dark"
          ? animation.workerStyle
          : (String(assetRef || animation.type || "").toLowerCase() === "city-workers-lit"
            ? "lit"
            : "dark"),
        workerCount: animation.workerCount ?? null,
        workerGroups: animation.workerGroups,
        workerLanternShare: animation.workerLanternShare,
        workerTrails: animation.workerTrails !== false,
        // Phase 58-w3.8s: figure-size multiplier (default 1.0 for
        // instances predating the field).
        workerSize: animation.workerSize ?? 1,
        // Phase 58-w3.9l: walk-sway (default 55 for instances predating it).
        workerSwayAmount: animation.workerSwayAmount ?? 55,
        workerClothingBrightness: animation.workerClothingBrightness ?? 1,
        workerTrailIntensity: animation.workerTrailIntensity ?? 100,
        workerCenterExclusion: animation.workerCenterExclusion === true,
        workerCenterExclusionRadius: animation.workerCenterExclusionRadius ?? 25,
        workerExclusionOffsetX: animation.workerExclusionOffsetX ?? 0,
        workerExclusionOffsetY: animation.workerExclusionOffsetY ?? 0,
        workerExclusionRingVisible: animation.workerExclusionRingVisible !== false,
        heatIrregularPulse: animation.heatIrregularPulse === true,
        // Phase 58-w3.9m: coded snow options.
        snowDensity: animation.snowDensity ?? 55,
        snowSpeed: animation.snowSpeed ?? 50,
        snowStorm: animation.snowStorm === true,
        snowFlakeSize: animation.snowFlakeSize ?? 50,
      },
    );
  }

  // ---- Phase 58-w3.8g: nearest-heat-source pulse sync ----------------
  // A heat room with heatShowSource=false + heatSyncNearestSource=true
  // breathes in phase with the NEAREST (room-polygon centroid distance,
  // normalized board space — deterministic across clients regardless of
  // canvas size) RUNNING heat animation that has a visible source on
  // the same board.
  //
  // Memoization (no O(N) running-list scan per room per frame):
  //   - heatSourceScanCache: the per-board visible-source list is built
  //     at most ONCE per draw frame (keyed on runtimePerf.frameIndex)
  //     and only when a synced heat room actually asks for it.
  //   - heatNearestSourceCache: the chosen source per (board, room) is
  //     keyed by the source-set signature (joined instance ids) and
  //     re-resolved only when that set changes (source started/stopped).
  // Fallbacks: no visible source running → own clock; the source
  // stopping mid-run → re-resolve to the next nearest (or own clock).
  // The transition is a phase SNAP, not a blend — operator-accepted
  // tradeoff (spec: "if trivial, snap is acceptable"); the glow alpha
  // floor keeps the room painting through the snap (SSR trap).
  let heatSourceScanCache = { frameIndex: -1, byBoard: new Map() };
  const heatNearestSourceCache = new Map(); // `${boardId}::${roomId}` → { sig, sourceId }

  function getRunningHeatSources(boardId) {
    const state = ctx.state;
    const frameIndex = Number(state.runtimePerf?.frameIndex) || 0;
    if (heatSourceScanCache.frameIndex !== frameIndex) {
      heatSourceScanCache = { frameIndex, byBoard: new Map() };
    }
    let cached = heatSourceScanCache.byBoard.get(boardId);
    if (cached) {
      return cached;
    }
    const now = performance.now();
    const sources = [];
    for (const entry of state.runningAnimations) {
      if (!entry || entry.scope !== "room" || entry.boardId !== boardId) continue;
      if (!entry.roomId || entry.heatShowSource === false) continue;
      if (!Number.isFinite(entry.startedAt) || now < entry.startedAt) continue;
      // resolveRoomCodedEffectType maps the legacy "generator-heat"
      // alias to "heat" — alias instances count as sources too.
      if (ctx.resolveRoomCodedEffectType(entry.roomAssetRef || entry.type) !== "heat") continue;
      sources.push(entry);
    }
    cached = { sources, sig: sources.map((entry) => entry.id).join("|") };
    heatSourceScanCache.byBoard.set(boardId, cached);
    return cached;
  }

  function resolveHeatSyncPlaybackAge(animation, ownPlaybackAge) {
    const { sources, sig } = getRunningHeatSources(animation.boardId);
    if (sources.length === 0) {
      return ownPlaybackAge; // no visible source running → own clock
    }
    const cacheKey = `${animation.boardId ?? ""}::${animation.roomId ?? ""}`;
    const cachedChoice = heatNearestSourceCache.get(cacheKey);
    let source = cachedChoice && cachedChoice.sig === sig
      ? sources.find((entry) => entry.id === cachedChoice.sourceId) ?? null
      : null;
    if (!source) {
      const board = ctx.getBoard(animation.boardId);
      const ownRoom = board?.rooms?.find((entry) => entry.id === animation.roomId);
      if (!ownRoom) {
        return ownPlaybackAge;
      }
      const ownCenter = ctx.getRoomLabelPosition(ownRoom, animation.boardId);
      let bestDist = Number.POSITIVE_INFINITY;
      for (const candidate of sources) {
        const candidateRoom = board.rooms.find((entry) => entry.id === candidate.roomId);
        if (!candidateRoom) continue;
        const center = ctx.getRoomLabelPosition(candidateRoom, animation.boardId);
        const dist = Math.hypot(center.x - ownCenter.x, center.y - ownCenter.y);
        // Deterministic tie-break on instance id so every client picks
        // the same source when two are equidistant.
        if (dist < bestDist || (dist === bestDist && source && String(candidate.id) < String(source.id))) {
          bestDist = dist;
          source = candidate;
        }
      }
      if (!source) {
        return ownPlaybackAge;
      }
      if (heatNearestSourceCache.size > 256) {
        heatNearestSourceCache.clear(); // bounded — rooms are few, this never hits in practice
      }
      heatNearestSourceCache.set(cacheKey, { sig, sourceId: source.id });
    }
    // Source clock: elapsed since the source's (epoch-hydrated, see
    // live-sync snapshot apply) startedAt × global animationSpeed ×
    // source speed — then × source speed AGAIN to mirror the heat
    // branch's historical double speed application (playbackAge above).
    // Using the SOURCE's speed for both factors means the synced room
    // evaluates the source's exact pulse curve — in phase by
    // construction, whatever the synced room's own speed knob says.
    const sourceSpeed = ctx.clampRoomSpeed(source.speed ?? source.playbackSpeed ?? 1);
    const sourceAge = Math.max(
      0,
      ((performance.now() - Number(source.startedAt)) / 1000)
        * (Number(ctx.state.animationSpeed) || 1)
        * sourceSpeed,
    );
    return sourceAge * sourceSpeed;
  }

  // Scan running animations for a room-scoped (or cluster-member)
  // animation on (boardId, roomId) whose definition resolves to the
  // given coded effect type with breaksSolidColor=true. Returns
  // { age, speed, intensity } for the first match, or null. Age is
  // computed in the same units the effect's render branch uses
  // (seconds since start × state.animationSpeed × per-animation
  // speed) so the gate function sees identical timeline math.
  function clusterIncludesRoom(entry, roomId) {
    if (!entry || entry.scope !== "cluster" || !roomId) return false;
    const memberRoomIds = entry.memberRoomIds;
    if (!Array.isArray(memberRoomIds)) return false;
    for (let i = 0; i < memberRoomIds.length; i += 1) {
      if (String(memberRoomIds[i] || "").trim() === roomId) return true;
    }
    return false;
  }

  function findActiveBreakingGate(boardId, roomId, codedEffectType) {
    if (!boardId || !roomId || !codedEffectType) return null;
    const state = ctx.state;
    const now = performance.now();
    const running = Array.isArray(state?.runningAnimations) ? state.runningAnimations : [];
    for (const entry of running) {
      if (!entry || entry.boardId !== boardId) continue;
      if (!Number.isFinite(entry.startedAt) || now < entry.startedAt) continue;
      if (entry.scope === "room" && entry.roomId === roomId) {
        const def = ctx.getRoomAnimationDefinitionById(entry.type, boardId);
        if (!def || def.breaksSolidColor !== true) continue;
        const resolved = ctx.resolveRoomCodedEffectType(def.assetRef || entry.type);
        if (resolved !== codedEffectType) continue;
        const speed = ctx.clampRoomSpeed(entry.speed ?? def.speed ?? 1);
        const age = ((now - entry.startedAt) / 1000) * (Number(state.animationSpeed) || 1) * speed;
        return { age, speed, intensity: Number(def.intensity) || 1, seed: `${roomId}:${entry.id ?? ""}` };
      }
      if (entry.scope === "cluster") {
        if (!clusterIncludesRoom(entry, roomId)) continue;
        const clusterDef = ctx.getRoomAnimationDefinitionById(entry.type, boardId);
        if (!clusterDef || clusterDef.breaksSolidColor !== true) continue;
        const clusterResolved = ctx.resolveRoomCodedEffectType(clusterDef.assetRef || entry.type);
        if (clusterResolved !== codedEffectType) continue;
        const memberViews = ctx.buildClusterMemberRuntimeViews(entry);
        for (const memberView of memberViews) {
          if (memberView?.roomId !== roomId) continue;
          const memberAnimation = memberView.animation;
          if (!memberAnimation) continue;
          const def = ctx.getRoomAnimationDefinitionById(memberAnimation.type, boardId);
          if (!def || def.breaksSolidColor !== true) continue;
          const resolved = ctx.resolveRoomCodedEffectType(def.assetRef || memberAnimation.type);
          if (resolved !== codedEffectType) continue;
          const memberStart = Number.isFinite(memberAnimation.startedAt)
            ? memberAnimation.startedAt
            : entry.startedAt;
          if (!Number.isFinite(memberStart) || now < memberStart) continue;
          const speed = ctx.clampRoomSpeed(memberAnimation.speed ?? entry.speed ?? def.speed ?? 1);
          const age = ((now - memberStart) / 1000) * (Number(state.animationSpeed) || 1) * speed;
          return { age, speed, intensity: Number(def.intensity) || 1, seed: `${roomId}:${memberAnimation.id ?? entry.id ?? ""}` };
        }
      }
    }
    return null;
  }

  // Does (boardId, roomId) currently have any running
  // room-scoped (or cluster-member) animation whose resolved coded
  // effect is solid-color? Used to suppress the hull-flicker
  // overlay when it's coupled with solid-color via breaksSolidColor.
  function roomHasSolidColorSibling(boardId, roomId) {
    if (!boardId || !roomId) return false;
    const state = ctx.state;
    const running = Array.isArray(state?.runningAnimations) ? state.runningAnimations : [];
    for (const entry of running) {
      if (!entry || entry.boardId !== boardId) continue;
      if (entry.scope === "room" && entry.roomId === roomId) {
        const def = ctx.getRoomAnimationDefinitionById(entry.type, boardId);
        const assetType = ctx.normalizeRoomAssetType(def?.assetType);
        if (assetType !== "coded") continue;
        const resolved = ctx.resolveRoomCodedEffectType(def?.assetRef || entry.type);
        if (resolved === "solid-color") return true;
      }
      if (entry.scope === "cluster" && clusterIncludesRoom(entry, roomId)) {
        const def = ctx.getRoomAnimationDefinitionById(entry.type, boardId);
        const assetType = ctx.normalizeRoomAssetType(def?.assetType);
        if (assetType !== "coded") continue;
        const resolved = ctx.resolveRoomCodedEffectType(def?.assetRef || entry.type);
        if (resolved === "solid-color") return true;
      }
    }
    return false;
  }

  function roomHasActiveAnimationType(boardId, roomId, animationType, now = performance.now()) {
    if (!boardId || !roomId || !animationType) return false;
    const state = ctx.state;
    const running = Array.isArray(state?.runningAnimations) ? state.runningAnimations : [];
    for (let i = 0; i < running.length; i += 1) {
      const entry = running[i];
      if (!entry || entry.boardId !== boardId || entry.scope !== "room") continue;
      if (entry.roomId !== roomId || entry.type !== animationType) continue;
      if (entry.fadeOutStartedAtEpochMs) continue;
      if (Number.isFinite(entry.startedAt) && now < entry.startedAt) continue;
      return true;
    }
    for (let i = 0; i < running.length; i += 1) {
      const entry = running[i];
      if (!entry || entry.boardId !== boardId || entry.scope !== "cluster") continue;
      if (entry.fadeOutStartedAtEpochMs || entry.type !== animationType) continue;
      if (!clusterIncludesRoom(entry, roomId)) continue;
      let hasLinkedMember = false;
      for (let j = 0; j < running.length; j += 1) {
        const candidate = running[j];
        if (candidate?.scope === "room" && candidate.parentClusterRunId === entry.id && candidate.roomId === roomId) {
          hasLinkedMember = true;
          break;
        }
      }
      if (hasLinkedMember) continue;
      const delayMs = Number(entry.memberStartDelays?.[roomId]) || 0;
      if (Number.isFinite(entry.startedAt) && now < entry.startedAt + delayMs) continue;
      return true;
    }
    return false;
  }

  // Phase 58-w3.8p — coded-effect options contract shared by the
  // inside + outside scopes, mirroring the per-instance options the
  // room path (drawRoomComposition) hands drawEffectVisual.
  //
  // Phase 58-w3.9n — read INSTANCE-FIRST with definition fallback (was
  // definition-only). The room path always read the running instance, and
  // the live editor (w3.9i) mutates the running instance for its dashboard-
  // local coded preview — but inside/outside rendered from the definition,
  // so live-edit coded changes (and trigger-time option overrides like
  // "Sturm") were INERT on the inside/outside board (operator UAT
  // 2026-06-27: storm snow never rendered; standing intent: room/inside/
  // outside identical except trigger area). Reading the instance first
  // fixes that. The fallback keeps the w3.8p "full editor drives the live
  // board" behaviour intact: a fresh trigger that did NOT carry a given
  // coded field leaves instance[key] === undefined, so `pick` falls through
  // to the definition exactly as before; only fields the instance actually
  // carries (live-edit set them, or trigger-global now plumbs them) win.
  // Defaults reproduce each effect's standalone look, so the full-screen
  // overlay effects (hull-flicker / intruder-alert / power-outage) are
  // unaffected — they ignore these fields.
  function buildScopedCodedEffectOptions(definition, instance, { densityFactor = 1, fadeMul = 1 } = {}) {
    const pick = (key) => (instance?.[key] !== undefined && instance?.[key] !== null
      ? instance[key]
      : definition?.[key]);
    return {
      densityFactor,
      // Phase 58-w3.9h: fold the global fade multiplier into the coded
      // effect's opacity so inside/outside coded effects ramp too.
      opacity: (Number.isFinite(Number(pick("opacity"))) ? Number(pick("opacity")) : 1) * fadeMul,
      slimeInstanceId: instance?.id,
      colorHex: pick("colorHex"),
      heatShowSource: pick("heatShowSource") !== false,
      workerStyle: pick("workerStyle") === "lit" ? "lit" : "dark",
      workerCount: pick("workerCount") ?? null,
      workerGroups: pick("workerGroups"),
      workerLanternShare: pick("workerLanternShare"),
      workerTrails: pick("workerTrails") !== false,
      workerSize: pick("workerSize") ?? 1,
      workerSwayAmount: pick("workerSwayAmount") ?? 55,
      workerClothingBrightness: pick("workerClothingBrightness") ?? 1,
      workerTrailIntensity: pick("workerTrailIntensity") ?? 100,
      workerCenterExclusion: pick("workerCenterExclusion") === true,
      workerCenterExclusionRadius: pick("workerCenterExclusionRadius") ?? 25,
      workerExclusionOffsetX: pick("workerExclusionOffsetX") ?? 0,
      workerExclusionOffsetY: pick("workerExclusionOffsetY") ?? 0,
      workerExclusionRingVisible: pick("workerExclusionRingVisible") !== false,
      heatIrregularPulse: pick("heatIrregularPulse") === true,
      // Phase 58-w3.9m: coded snow options (Dichte / Geschwindigkeit / Sturm).
      snowDensity: pick("snowDensity") ?? 55,
      snowSpeed: pick("snowSpeed") ?? 50,
      snowStorm: pick("snowStorm") === true,
      snowFlakeSize: pick("snowFlakeSize") ?? 50,
    };
  }

  const linkedBeaconSequences = new WeakMap();

  function drawInsideGlobalVisual(animation, age, fadeMul = 1) {
    const state = ctx.state;
    const c = ctx.canvasCtx;
    const boardId = animation.boardId ?? state.boardId;
    const profile = ctx.getInsideFxProfile(boardId);
    const definition = profile.animations.find((entry) => entry.id === animation.type) ?? null;
    const codedEffectType = ctx.resolveInsideCodedEffectType(definition?.assetRef ?? animation.type);
    // The finale draws its own masks so the jump light can fade across the hull.
    const masksHull = definition?.assetType !== "gif" && definition?.assetType !== "mp4" &&
      (codedEffectType === "hyperspace-jump" || codedEffectType === "ship-breakup");
    const usesBoardAnchors = codedEffectType === "warning-beacons" && animation.effectSequence?.beaconRoomIds?.length;
    if (!masksHull && !usesBoardAnchors && !ctx.clipToInsideShip(boardId)) return;
    const intensity = ctx.clampOutsideIntensity(definition?.intensity ?? animation.intensity ?? 1);
    const speed = ctx.clampOutsideSpeed(definition?.speed ?? 1);
    const elapsed = (performance.now() - animation.startedAt) / 1000;
    const timeline = animation.effectSequence?.abortedJump ? elapsed
      : animation.effectSequence && codedEffectType !== "warning-beacons" ? Math.max(0, elapsed) : age * speed;
    // Phase 58 Wave 3.8n: inside transform draw rect (mp4/gif). With the
    // defaults (stretch=true, rotation 0) this is the full canvas, so the
    // paint is identical to the legacy fullscreen draw. Coded inside
    // effects below ignore it (drawEffectVisual paints its own region).
    const insideRect = resolveInsideAssetDrawRect(animation, definition);

    if (definition?.assetType === "gif") {
      // Phase 58: inside-gif reads per-animation playback mode from
      // the running instance (falls back to definition for preview).
      const insideGifMode = animation?.playbackMode || definition?.playbackMode || "loop";
      const insideGifDir = animation?.playbackDirection || definition?.playbackDirection || "forward";
      // Phase 58 Wave 3.8l: inside-gif play-then-freeze runs the SAME
      // phase state machine as the room/outside gif paths (forward →
      // frozen-last → reverse → frozen-first). maybeTransitionGifPlayback-
      // Phase is scope-agnostic (operates on the animation object), and
      // the dispatch-side re-trigger flip
      // (advanceReversibleFreezePhaseIfPossible) only mutates that object
      // — so the inside Freeze gif now honors its reverse-on-retrigger
      // config. Before this the inside path passed only the static
      // initial direction AND the ctx.getGifPlaybackFrame wrapper dropped
      // even that, so reverse never took effect (operator spec 2026-06-08:
      // "reverse on-retrigger soll auch hier funktionieren").
      const insideGifIsPlayThenFreeze = insideGifMode === "play-then-freeze";
      // Phase 58 Wave 3.8q (2026-06-08): LEG-LOCAL playback timeline for
      // inside play-then-freeze gifs. The cross-client `timeline` (= age,
      // derived from the snapshot-hydrated startedAt epoch) is UNRELIABLE
      // on the projector (/ssr, FINAL role): the re-trigger re-stamp
      // (advanceReversibleFreezePhaseIfPossible re-stamps startedAtEpochMs)
      // does not always propagate through the live-sync poll/edit-room
      // version race (runtime-live-sync-core.js Wave 3.7r). When it doesn't,
      // the reverse leg inherits the FORWARD leg's epoch, so `age` is
      // already >> the gif's total duration at the first reverse frame:
      // the reverse cursor instantly clamps to the first frame (no visible
      // reverse) AND maybeTransitionGifPlaybackPhase's completion check
      // (elapsedScaledSec >= total) fires the moment the gif decodes →
      // reverse-then-disappear dispatches stopAnimation almost immediately.
      // Operator UAT 2026-06-08: first re-trigger VANISHES (BUG 1) and the
      // configured end fires before the media has played (BUG 2).
      //
      // Fix: for play-then-freeze, measure the timeline from when THIS
      // client first OBSERVED the current phase (forward / reverse), not
      // from the cross-client epoch. The leg clock is deferred until the
      // gif is actually decoded (total > 0) so a cold decode never eats
      // into the leg's visible playback. The same leg-local value drives
      // BOTH the EOS/transition check and the frame cursor, so the full
      // leg ALWAYS plays to true completion before the end transition,
      // for forward AND reverse, regardless of epoch propagation. The mp4
      // inside path is already leg-local (video.currentTime) and unchanged;
      // the room gif path (drawRoomComposition) is intentionally left as-is
      // (regression-protected; its reverse-then-freeze-first end has no
      // stopAnimation dispatch, so the stale-age cursor clamp is masked).
      let insideGifTimeline = timeline;
      if (insideGifIsPlayThenFreeze) {
        const insideGifTotalSec = ctx.getGifPlaybackTotalDurationSec?.(definition.assetRef) || 0;
        const insideGifLegPhase = animation?.playbackPhase || "forward";
        if (animation._gifLegPhase !== insideGifLegPhase) {
          animation._gifLegPhase = insideGifLegPhase;
          animation._gifLegStartPerfMs = performance.now();
        }
        // Defer the leg clock until the gif is decoded — keeps the cold-
        // decode window out of the leg's visible time on both legs.
        if (!(insideGifTotalSec > 0) || !Number.isFinite(animation._gifLegStartPerfMs)) {
          animation._gifLegStartPerfMs = performance.now();
        }
        insideGifTimeline = Math.max(0, (performance.now() - animation._gifLegStartPerfMs) / 1000) * speed;
        ctx.maybeTransitionGifPlaybackPhase?.(animation, {
          totalDurationSec: insideGifTotalSec,
          elapsedScaledSec: insideGifTimeline,
        });
      }
      // Phase 58 Wave 3.7p parity: phase overrides the static direction
      // for play-then-freeze; empty string for the other modes so
      // loop / boomerang gifs keep the pure direction-driven timeline.
      const insideGifPhase = insideGifIsPlayThenFreeze ? (animation?.playbackPhase || "forward") : "";
      const frame = ctx.getGifPlaybackFrame(definition.assetRef, insideGifTimeline, insideGifMode, insideGifDir, insideGifPhase);
      // Phase 58 Wave 2.5: cleanup for inside-gif play-once-disappear.
      if (insideGifMode === "play-once-disappear" && animation) {
        const totalSec = ctx.getGifPlaybackTotalDurationSec?.(definition.assetRef) || 0;
        ctx.maybeDispatchPlaybackCleanup?.(animation, { hasReachedEnd: totalSec > 0 && timeline >= totalSec });
      }
      if (frame) {
        // Phase 58-w3.9h: global fade multiplier on top of inside gif alpha.
        c.globalAlpha = intensity * fadeMul;
        drawRoomAssetImage(c, frame, insideRect);
      }
      return;
    }

    if (definition?.assetType === "mp4") {
      // Phase 58 Wave 3.6: cache by BASE assetRef + instanceId; swap
      // video.src in-place on phase transitions via expectedSrcUrl.
      const insideMp4Phase = animation?.playbackPhase || "forward";
      // Phase 58 Wave 3.7i: frozen instances paint exclusively from the
      // fallback canvas (see room-mp4 path comment).
      const insideMp4IsFrozen = insideMp4Phase === "frozen-last" || insideMp4Phase === "frozen-first";
      const insideMp4UseReverseUrl = insideMp4Phase === "reverse" || insideMp4Phase === "frozen-first";
      const insideMp4ExpectedSrcUrl = ctx.resolveMp4AssetUrlForDirection?.(definition.assetRef, insideMp4UseReverseUrl ? "reverse" : "forward") || definition.assetRef;
      const insideMp4Mode2 = animation?.playbackMode || definition?.playbackMode || "loop";
      const videoEntry = ctx.getRoomVideoElement(definition.assetRef, {
        scope: "inside",
        instanceId: animation?.id,
        playbackMode: insideMp4Mode2,
      });
      if (videoEntry?.video) {
        const video = videoEntry.video;
        const targetRate = Math.max(0.15, Math.min(4, speed * state.animationSpeed));
        // Phase 57 (2026-06-01): backport room/outside-mp4 defense
        // level to inside-mp4. Previously bare `video.loop=true` +
        // unconditional drawImage(video) every rAF — no live-frame
        // check, no tier-fps gate, no fallback canvas. On modern PCs
        // /output/ rAF runs ~60Hz and snow.mp4 source is 30fps, so
        // every rAF oversampled the decoder → operator-reported
        // "konstantes leichtes Stockeln" (57-CONTEXT D-01/D-02).
        //
        // Uses the room-mp4 playback machinery (keyed by assetRef)
        // rather than outside-mp4 (keyed by boardId) so inside +
        // outside mp4 active on the same board cannot clobber each
        // other's playback state. Deviation from 57-01-PLAN.md
        // Change 1 text — equivalent defense level; documented in
        // 57-01-SUMMARY.md.
        const insideMp4Mode = animation?.playbackMode || definition.playbackMode || "loop";
        const insideMp4IsBoomerang = insideMp4Mode === "boomerang";
        const insideMp4Forward = insideMp4IsBoomerang ? ctx.resolveMp4AssetUrlForDirection?.(definition.assetRef, "forward") || definition.assetRef : null;
        const insideMp4Reverse = insideMp4IsBoomerang ? ctx.resolveMp4AssetUrlForDirection?.(definition.assetRef, "reverse") : null;
        const playbackState = ctx.ensureRoomMp4Playback?.(video, {
          scope: "inside",
          assetRef: definition.assetRef,
          expectedSrcUrl: insideMp4ExpectedSrcUrl,
          targetRate,
          // Phase 58: inside-mp4 reads playbackMode from the running
          // animation; falls back to definition for control-side
          // preview paths that don't carry an instance.
          playbackMode: insideMp4Mode,
          boomerangForwardSrc: insideMp4Forward,
          boomerangReverseSrc: insideMp4Reverse,
          instanceId: animation?.id || '',
          playbackPhase: insideMp4Phase,
        });
        // Phase 58 Wave 2.5: cleanup-dispatch for inside-mp4.
        ctx.maybeDispatchPlaybackCleanup?.(animation, { hasReachedEnd: Boolean(video.ended) });
        // Phase 58 Wave 3.7i: pass playbackState (freeze-frame pinning).
        ctx.maybeTransitionPlaybackPhase?.(animation, video, playbackState);
        if (playbackState) {
          ctx.maybeWrapRoomMp4Loop?.(video, playbackState);
        }
        // Phase 58-w3.9h: global fade multiplier on top of inside mp4 alpha.
        c.globalAlpha = intensity * fadeMul;
        const isSeeking = video.seeking === true;
        const haveLiveFrame =
          !isSeeking
          && video.readyState >= 2
          && Number(video.videoWidth) > 0
          && Number(video.videoHeight) > 0;
        // Phase 57 v1.1.5 (2026-06-02): rVFC-driven paint gate. The
        // bare time-throttle in shouldDrawOutsideMp4Now opens at
        // 22ms (45fps balanced tier) but snow.mp4 decodes at ~17-24fps
        // under SSR load → ~40% of live paints redrew the SAME decoded
        // frame, producing duplicate pixels in the encoder stream
        // (operator-visible "frame drop" / "kleine hänger" 57-CONTEXT
        // 2026-06-01). hasNewDecodedFrame consumes the rVFC signal
        // (bindOutsideMp4FrameCallback / _bindRoomMp4FrameCallback)
        // and only authorizes a live paint when a NEW decoded frame
        // has arrived since the previous one. Fallback canvas replay
        // covers the "no new frame" rAF cycles so the canvas always
        // has content (Win32 capture budget preserved: 1 drawImage per
        // rAF, project_win32_ssr_canvas_damage.md). When rVFC is
        // unsupported, hasNewDecodedFrame returns false and the path
        // falls back to the v1.1.4 time-gate.
        // Phase 58 Wave 3.7h (2026-06-05): trust rVFC only while fresh
        // (see room-mp4 path comment — Firefox starvation degrades to
        // the tier time-gate). Inside path already captures the
        // fallback on every live paint, so no capture change needed.
        const rvfcFresh = Boolean(playbackState && ctx.isRvfcFresh?.(playbackState));
        const newFrame = Boolean(playbackState && ctx.hasNewDecodedFrame(playbackState));
        const gateAllows = playbackState
          ? (newFrame || (!rvfcFresh && ctx.shouldDrawOutsideMp4Now(playbackState)))
          : true;
        if (insideMp4IsFrozen && playbackState && ctx.getRoomMp4FallbackSource) {
          // Phase 58 Wave 3.7i: FROZEN paint mode — fallback canvas
          // only, zero per-frame video work (see room-mp4 comment).
          let frozenSrc = ctx.getRoomMp4FallbackSource(playbackState);
          if (!frozenSrc && haveLiveFrame) {
            ctx.captureRoomMp4FallbackFrame?.(playbackState, video);
            frozenSrc = ctx.getRoomMp4FallbackSource(playbackState);
          }
          if (frozenSrc) {
            // Phase 58 Wave 3.9f: pre-scaled 1:1 bitmap blit (see room-mp4
            // frozen branch / getFrozenScaledBitmap) — eliminates the
            // per-frame Firefox resample cost of the frozen inside frame.
            const frozenScaled = ctx.getFrozenScaledBitmap?.(playbackState, insideRect.w, insideRect.h);
            drawRoomAssetImage(c, frozenScaled || frozenSrc, insideRect);
            ctx.recordMp4PaintDiag?.(playbackState, "inside-mp4", "fallback");
          } else if (haveLiveFrame) {
            drawRoomAssetImage(c, video, insideRect);
            ctx.recordMp4PaintDiag?.(playbackState, "inside-mp4", "live");
          } else {
            ctx.recordMp4PaintDiag?.(playbackState, "inside-mp4", "no-frame");
          }
        } else if (playbackState && haveLiveFrame && gateAllows) {
          drawRoomAssetImage(c, video, insideRect);
          if (ctx.captureRoomMp4FallbackFrame) {
            ctx.captureRoomMp4FallbackFrame(playbackState, video);
          }
          ctx.markMp4FramePainted(playbackState);
          ctx.recordMp4PaintDiag?.(playbackState, "inside-mp4", "live");
        } else if (playbackState && ctx.getRoomMp4FallbackSource) {
          const src = ctx.getRoomMp4FallbackSource(playbackState);
          if (src) {
            drawRoomAssetImage(c, src, insideRect);
            ctx.recordMp4PaintDiag?.(playbackState, "inside-mp4", haveLiveFrame ? "gated-out" : "fallback");
          } else if (haveLiveFrame) {
            // Phase 57 v1.1.7 (2026-06-02): Bug A last-resort. Fallback
            // canvas not yet captured (first paint after lifecycle
            // change OR fallback init race). Use live <video> directly
            // — strictly better than leaving the region UNPAINTED
            // (main rAF's clearRect would bleed black through, producing
            // the operator-reported strobe on overlaid mp4s).
            drawRoomAssetImage(c, video, insideRect);
            if (ctx.captureRoomMp4FallbackFrame) {
              ctx.captureRoomMp4FallbackFrame(playbackState, video);
            }
            ctx.markMp4FramePainted(playbackState);
            ctx.recordMp4PaintDiag?.(playbackState, "inside-mp4", "live");
          } else if (!isSeeking && Number(video.videoWidth) > 0 && video.readyState >= 1) {
            // Phase 58 Wave 3.7: extended last-resort for concurrent-load
            // race (see room-mp4 path comment).
            drawRoomAssetImage(c, video, insideRect);
            if (ctx.captureRoomMp4FallbackFrame) {
              ctx.captureRoomMp4FallbackFrame(playbackState, video);
            }
            ctx.recordMp4PaintDiag?.(playbackState, "inside-mp4", "live");
          } else {
            ctx.recordMp4PaintDiag?.(playbackState, "inside-mp4", "no-frame");
          }
        } else {
          ctx.recordMp4PaintDiag?.(playbackState, "inside-mp4", "no-frame");
        }
        return;
      }
    }

    // Region-anchored effects use the same mapped play area as the clip.
    const insideRegionMetrics = ctx.getInsideRegionMetrics(boardId);
    const storedEffects = state.insideFxByBoard?.[boardId]?.animations ?? profile.animations;
    const groupSourceId = definition?.sequence?.flashGroupsFrom;
    const groupSource = groupSourceId && storedEffects.find(item => item.id === groupSourceId && item.assetRef === "ship-breakup");
    ctx.drawEffectVisual(
      codedEffectType,
      timeline,
      intensity,
      null,
      insideRegionMetrics,
      {
        ...buildScopedCodedEffectOptions(definition, animation, { fadeMul }),
        abortFade: fadeMul,
        shipBoardId: boardId,
        effectSequence: animation.effectSequence,
        flashGroups: groupSource?.sequence?.flashGroups,
      },
    );
    const beaconId = animation.effectSequence?.warningBeaconAnimationId;
    const beacons = beaconId && storedEffects.find(item => item.id === beaconId && item.assetRef === "warning-beacons");
    if (beacons?.sequence && elapsed >= 0) {
      let sequence = linkedBeaconSequences.get(beacons.sequence);
      if (!sequence) {
        sequence = window.TT_BEAMER_EFFECT_SEQUENCE.makeEffectSequence(beacons.sequence, "warning-beacons");
        linkedBeaconSequences.set(beacons.sequence, sequence);
      }
      ctx.drawEffectVisual("warning-beacons", elapsed * ctx.clampOutsideSpeed(beacons.speed ?? 1),
        ctx.clampOutsideIntensity(beacons.intensity ?? 1), null, insideRegionMetrics, {
          ...buildScopedCodedEffectOptions(beacons, null, { fadeMul }),
          shipBoardId: boardId,
          effectSequence: sequence,
          beaconIntensityByRoom: animation.effectSequence.warningBeaconIntensityByRoom,
        });
    }
  }

  // Phase 58 Wave 3.7s (2026-06-06): not-started-yet paint gate. The
  // original bare `now < startedAt` skip exists for staggered cluster
  // starts (startedAt stamped into the FUTURE by startDelayMs) — but it
  // also fired for ONE rAF right after a re-trigger phase flip: the
  // dispatch re-stamps startedAt = performance.now() from an input/WS
  // task INSIDE the current frame, while the next draw(now) receives the
  // rAF timestamp which is the frame's vsync BEGIN time — measured
  // dStart = +3.7 ms on the flip tick (debug file
  // phase-58-gif-final-desync.md). The canvas clears every rAF, so the
  // skipped paint left the room region TRANSPARENT for that frame — the
  // operator's re-trigger "Blitz" (fourth occurrence of the "bare return
  // on a clearing canvas" class). For play-then-freeze instances mid
  // phase-machine (playbackPhase set — re-stamps always set it; fresh
  // staggered dispatches never do) we therefore DON'T skip: the age is
  // clamped to 0, which renders exactly the frozen boundary frame
  // (reverse at age 0 = last frame = frozen-last image; forward at age 0
  // = first frame = frozen-first image) — frame-perfect continuity, no
  // gap. Genuine future starts (stagger) keep the skip.
  function shouldSkipNotYetStartedAnimation(animation, now) {
    if (animation?.scope === "room" && animation.fadeOutStartedAtEpochMs > 0 &&
      animation.fadeOutStartedAtEpochMs <= animation.startedAtEpochMs) return true;
    if (!Number.isFinite(animation?.startedAt) ||
        now >= animation.startedAt - (animation.effectSequence?.abortedJump?.leadMs ?? 0)) {
      return false;
    }
    const isPhaseMachineInstance =
      (animation.playbackMode || "loop") === "play-then-freeze"
      && typeof animation.playbackPhase === "string"
      && animation.playbackPhase.length > 0;
    return !isPhaseMachineInstance;
  }

  function roomPaintTarget(room, boardId) {
    if (!room.meta?.projectionObject) {
      return { context: ctx.canvasCtx, metrics: ctx.getRoomRenderMetrics(room, boardId) };
    }
    const output = ctx.getOutputRole() === ctx.OUTPUT_ROLE_FINAL;
    if (!output && (ctx.state.uiView !== "dashboard" || ctx.state.alignMode)) return null;
    if (!objectViewport) {
      if (output) {
        objectViewport = { width: window.innerWidth, height: window.innerHeight,
          x: 0, y: 0, boardWidth: window.innerWidth, boardHeight: window.innerHeight };
      } else {
        const layout = document.getElementById("projection-object-layout");
        if (!layout || layout.hasAttribute("hidden")) return null;
        const parent = layout.closest(".projection-area");
        const viewport = parent.getBoundingClientRect();
        const board = layout.getBoundingClientRect();
        objectViewport = { parent, width: parent.clientWidth, height: parent.clientHeight,
          x: board.left - viewport.left, y: board.top - viewport.top, boardWidth: board.width, boardHeight: board.height };
      }
    }
    const { parent, width, height, x, y, boardWidth, boardHeight } = objectViewport;
    if (!objectCanvas) {
      objectCanvas = document.createElement("canvas");
      if (!output) {
        // Dashboard preview layers #projection-object-effects over the scaled
        // .projection-area container. On /ssr (OUTPUT_ROLE_FINAL), keep
        // objectCanvas strictly off-DOM and composite it directly inside the
        // single visible output canvas (#fx-gl-canvas / #fx-canvas) in
        // postDrawMeshWarp — avoids Windows Chrome DirectComposition /
        // TabCapture 250-300 ms stalls whenever an overlay <canvas> layer
        // transitions between active and idle (e.g. suppressOthers start/stop).
        objectCanvas.id = "projection-object-effects";
        objectCanvas.setAttribute("aria-hidden", "true");
        (parent ?? document.body).append(objectCanvas);
      }
    }
    if (objectCanvas.width !== width) objectCanvas.width = width;
    if (objectCanvas.height !== height) objectCanvas.height = height;
    paintedObjects = true;
    objectCanvasDirty = true;
    const shape = window.TT_BEAMER_PROJECTION_OBJECTS?.getGeometry(boardId, room, output);
    const toPixels = ([u, v]) => [x + u * boardWidth, y + v * boardHeight];
    const pixels = (shape?.polygon ?? room.polygon).map(toPixels);
    const context = objectCanvas.getContext("2d");
    if (!shape?.corners) return { context, metrics: ctx.getRoomRenderMetrics(room, boardId, pixels), pixels };
    const corners = shape.corners.map(toPixels);
    const [topLeft, topRight, bottomRight, bottomLeft] = corners;
    const direction = axis => (topRight[axis] - topLeft[axis]) + (bottomRight[axis] - bottomLeft[axis]);
    const angle = Math.atan2(direction(1), direction(0));
    const [cx, cy] = [0, 1].map(axis => corners.reduce((sum, point) => sum + point[axis], 0) / 4);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const local = pixels.map(([u, v]) => {
      const dx = u - cx, dy = v - cy;
      return [cx + dx * cos + dy * sin, cy - dx * sin + dy * cos];
    });
    return { context, metrics: ctx.getRoomRenderMetrics(room, boardId, local), pixels,
      orient() { context.translate(cx, cy); context.rotate(angle); context.translate(-cx, -cy); } };
  }

  function drawAnimation(animation, now, presentation = null, presentationAgeMs = 0, outage = null, nowEpochMs = Date.now(), releasing = null) {
    const state = ctx.state;
    const c = ctx.canvasCtx;
    const fx = window.TT_BEAMER_EFFECT_SEQUENCE;
    const outageBlend = outage ? window.TT_BEAMER_RUNTIME_ANIMATION_FADE.computeFadeMultiplier(outage, now) : 0;
    const level = roomId => {
      const current = presentation
        ? fx.presentationPowerLevel(presentation, animation, presentationAgeMs, roomId)
        : releasing
          ? fx.presentationReleaseLevel(releasing, animation, nowEpochMs, roomId)
          : 1;
      return outage && roomId ? current * fx.roomOutageLevel(outage, animation, nowEpochMs - outage.startedAtEpochMs, roomId,
        outageBlend) : current;
    };
    if (shouldSkipNotYetStartedAnimation(animation, now)) {
      return;
    }
    if (animation.scope === "cluster") {
      if (animation.boardId !== state.boardId) {
        return;
      }
      const board = ctx.getBoard(animation.boardId);
      const memberViews = ctx.buildClusterMemberRuntimeViews(animation);
      for (const memberView of memberViews) {
        const memberLevel = level(memberView.roomId);
        if (memberLevel <= 0) continue;
        const room = board.rooms.find((entry) => entry.id === memberView.roomId);
        if (!room) {
          continue;
        }
        const memberAnimation = memberView.animation;
        if (shouldSkipNotYetStartedAnimation(memberAnimation, now)) {
          continue;
        }
        const runtimeSpeed = ctx.clampRoomSpeed(memberAnimation.speed ?? animation.speed ?? 1);
        // Phase 58 Wave 3.7s: clamp — a re-stamped startedAt can sit up
        // to one frame in the future of the rAF timestamp (see
        // shouldSkipNotYetStartedAnimation); a negative age must render
        // as age 0 (the frozen boundary frame), not skip or extrapolate.
        const age = Math.max(0, ((now - Number(memberAnimation.startedAt)) / 1000) * state.animationSpeed * runtimeSpeed);
        const target = roomPaintTarget(room, animation.boardId);
        if (!target) continue;
        const { context: c, metrics: roomMetrics, pixels } = target;
        c.save();
        try {
          const clipped = pixels ? ctx.clipToPolygon(pixels, { context: c }) : ctx.clipToRoom(room, animation.boardId);
          if (!clipped) {
            continue;
          }
          target.orient?.();
          const memberConcurrencyKey = `${animation.boardId ?? ""}::${room.id ?? ""}`;
          const memberConcurrency = state.runtimePerf.roomConcurrencyByKey?.get(memberConcurrencyKey) ?? 0;
          // Phase 57 v1.1.7 (2026-06-02): also lift when an inside-
          // animation is concurrently active on this board (Bug B).
          const insideConcurrent = (state.runtimePerf.insideAnimationCountByBoard?.get(animation.boardId ?? "") ?? 0) > 0;
          if (memberConcurrency >= 2 || insideConcurrent) {
            c.globalCompositeOperation = "lighter";
          }
          const memberFadeMul = window.TT_BEAMER_RUNTIME_ANIMATION_FADE
            .computeFadeMultiplier(memberAnimation, now);
          drawRoomComposition(memberAnimation, age, room, roomMetrics, memberFadeMul * memberLevel, c);
        } finally {
          c.restore();
        }
      }
      return;
    }
    if (animation.scope === "room" && animation.parentClusterRunId) {
      const hasClusterController = state.runningAnimations.some(
        (entry) => entry?.id === animation.parentClusterRunId && entry?.scope === "cluster",
      );
      if (hasClusterController) {
        return;
      }
    }
    const lightLevel = level(animation.roomId);
    if (lightLevel <= 0) return;
    const runtimeSpeed = animation.scope === "room" ? ctx.clampRoomSpeed(animation.speed ?? 1) : 1;
    // Phase 58 Wave 3.7s: same negative-age clamp as the cluster-member
    // branch above (re-stamped startedAt up to one frame in the future).
    const age = Math.max(0, ((now - animation.startedAt) / 1000) * state.animationSpeed * runtimeSpeed);
    if (animation.scope === "room") {
      if (animation.boardId !== state.boardId) {
        return;
      }
      const room = ctx.getBoard(animation.boardId).rooms.find((entry) => entry.id === animation.roomId);
      if (!room) {
        return;
      }
      const target = roomPaintTarget(room, animation.boardId);
      if (!target) return;
      const { context: c, metrics: roomMetrics, pixels } = target;
      c.save();
      try {
        const clipped = pixels ? ctx.clipToPolygon(pixels, { context: c }) : ctx.clipToRoom(room, animation.boardId);
        if (!clipped) {
          return;
        }
        target.orient?.();
        // Order-invariant layering: when this room has ≥ 2 concurrent
        // running animations, draw with additive composite so no effect can
        // occlude another regardless of trigger order. Type-independent:
        // coded, mp4, and gif all route through drawRoomComposition.
        const concurrencyKey = `${animation.boardId ?? ""}::${animation.roomId ?? ""}`;
        const roomConcurrency = state.runtimePerf.roomConcurrencyByKey?.get(concurrencyKey) ?? 0;
        // Phase 57 v1.1.7 (2026-06-02): also lift when an inside-
        // animation is concurrently active on this board (Bug B).
        const insideConcurrent = (state.runtimePerf.insideAnimationCountByBoard?.get(animation.boardId ?? "") ?? 0) > 0;
        if (roomConcurrency >= 2 || insideConcurrent) {
          c.globalCompositeOperation = "lighter";
        }
        const roomFadeMul = window.TT_BEAMER_RUNTIME_ANIMATION_FADE
          .computeFadeMultiplier(animation, now);
        const replacement = state.runtimePerf.roomAnimationReplacements?.get(`${concurrencyKey}::${animation.type}`) ?? 0;
        if (replacement < 1) drawRoomComposition(animation, age, room, roomMetrics, roomFadeMul * (1 - replacement) * lightLevel, c);
      } finally {
        c.restore();
      }
      return;
    }
    if (ctx.isOutsideAnimationType?.(animation.type, animation.boardId ?? ctx.state.boardId)
      || animation.type === "outside-space") {
      // Outside is rendered in a dedicated isolated layer path — skip
      // the normal inside-ship rendering for ANY animation type the
      // board's outside profile knows about.
      return;
    }

    c.save();
    try {
      // Phase 57 v1.1.7 (2026-06-02): Bug B — when any room animation
      // is concurrently active on this board, draw the inside-
      // animation with additive composite so it cannot opaquely cover
      // the room animation regardless of trigger order. Mirrors the
      // Phase 12 room-room layering pattern.
      const roomConcurrent = (state.runtimePerf.roomAnimationCountByBoard?.get(animation.boardId ?? state.boardId ?? "") ?? 0) > 0;
      // Phase 58 Wave 3.8r (2026-06-08): order-independent INSIDE↔INSIDE
      // layering. Two concurrent inside animations (operator spec: heat
      // coded + snow mp4/gif) used to draw with the default source-over
      // composite, so whichever ran LATER painted opaquely over the
      // earlier one — heat→snow hid snow, only snow→heat worked. Count
      // inside animations on this board (insideAnimationCountByBoard) and,
      // when ≥ 2 run concurrently, lift to additive composite exactly like
      // the room-room ≥2 lift (drawAnimation room branch) and the
      // room↔inside lift above. Under "lighter" each inside layer ADDS, so
      // no layer can occlude another regardless of trigger order. The heat
      // ambient base and city-workers always-paint vignette read this
      // composite (they never force source-over), so their SSR no-strobe
      // bases brighten by a negligible amount instead of clearing what is
      // beneath — single-inside-animation looks (count < 2) are unchanged.
      const insideConcurrent = (state.runtimePerf.insideAnimationCountByBoard?.get(animation.boardId ?? state.boardId ?? "") ?? 0) >= 2;
      const jump = animation.effectSequence?.abortedJump;
      const settledWarp = (jump?.wasSuppressing ?? jump?.wasRunning) && jump.elapsed >= fx.powerFadeEnd(jump.warp);
      const useAdditive = settledWarp ? state.runningAnimations.some(entry =>
        entry.scope === "global" && entry.boardId === animation.boardId && jump.warp.retainAnimationIds.includes(entry.type))
        : roomConcurrent || insideConcurrent;
      if (useAdditive) {
        c.globalCompositeOperation = "lighter";
      }
      const insideFadeMul = animation.effectSequence?.kind === "hyperspace-jump" ? fx.jumpVisualFade(animation, Date.now())
        : jump && !animation.fadeOutStartedAtEpochMs ? 1
        : window.TT_BEAMER_RUNTIME_ANIMATION_FADE.computeFadeMultiplier(animation, now);
      drawInsideGlobalVisual(animation, age, insideFadeMul * lightLevel);
    } finally {
      c.restore();
    }
  }

  function drawAnimationSafely(animation, now, presentation, presentationAgeMs, outage, nowEpochMs, releasing = null) {
    try {
      drawAnimation(animation, now, presentation, presentationAgeMs, outage, nowEpochMs, releasing);
      return true;
    } catch (error) {
      ctx.logRender.error("animation_render_failed", {
        event: "animation-render-failed",
        animationId: animation.id,
        boardId: ctx.state.boardId,
        error: String(error?.message || error),
      });
      return false;
    }
  }

  function drawOutsideFxLayer(now, presentation = null, nowEpochMs = Date.now(), releasing = null) {
    const state = ctx.state;
    const c = ctx.canvasCtx;
    const outside = ctx.getOutsideFxProfile(state.boardId);
    if (!outside.enabled) {
      outsideClock = null;
      ctx.clearOutsideMp4PlaybackState(state.boardId);
      ctx.clearOutsideTimelineState(state.boardId);
      return;
    }
    const selectedDefinition = ctx.getSelectedOutsideAnimationDefinition(state.boardId);
    if (!selectedDefinition) {
      outsideClock = null;
      ctx.clearOutsideMp4PlaybackState(state.boardId);
      ctx.clearOutsideTimelineState(state.boardId);
      return;
    }
    // Align outside with the room/instance model — when a
    // running outside animation exists for this board, its per-instance
    // values (intensity/speed/opacity/mode/direction) drive the draw so
    // Live Editor changes and trigger-time captures win over the
    // definition's latest uncommitted edits. Fall back to the definition
    // only when no running instance carries the field (legacy snapshot
    // safety).
    const runningInstance = state.runningAnimations.find(
      (anim) => anim?.scope === "global"
        && anim?.boardId === state.boardId
        && anim?.type === selectedDefinition.id,
    ) ?? null;
    const pickInstance = (key, fallback) => {
      const raw = runningInstance?.[key];
      return raw === undefined || raw === null || raw === "" ? fallback : raw;
    };
    const effectiveIntensity = Number(pickInstance("intensity", selectedDefinition.intensity));
    const effectiveSpeed = Number(pickInstance("speed", selectedDefinition.speed));
    const effectiveOpacity = Number(pickInstance("opacity", selectedDefinition.opacity ?? 1));
    const effectiveMode = pickInstance("mode", selectedDefinition.mode);
    const effectiveDirectionRaw = pickInstance("direction", selectedDefinition.direction);
    const outsideLifecycleKey = ctx.buildOutsideLifecycleKey(state.boardId, selectedDefinition);
    const elapsedSeconds = ctx.resolveOutsideElapsedSeconds(now, {
      boardId: state.boardId,
      lifecycleKey: outsideLifecycleKey,
    }) * state.animationSpeed;
    const boost = window.TT_BEAMER_EFFECT_SEQUENCE?.outsideBoost(presentation, nowEpochMs) ?? { speed: 1, intensity: 1 };
    const clockKey = `${state.boardId}:${outsideLifecycleKey}`;
    if (outsideClock?.key !== clockKey || elapsedSeconds < outsideClock.elapsed) {
      outsideClock = { key: clockKey, elapsed: elapsedSeconds, speed: boost.speed, extra: 0 };
    }
    outsideClock.extra += (elapsedSeconds - outsideClock.elapsed) * ((outsideClock.speed + boost.speed) * .5 - 1);
    outsideClock.elapsed = elapsedSeconds;
    outsideClock.speed = boost.speed;
    const timeline = ctx.resolveOutsideTimeline(elapsedSeconds + outsideClock.extra, effectiveSpeed);
    const effectiveDirection = effectiveDirectionRaw === "reverse" ? "reverse" : "forward";
    // Phase 58-w3.9h: global fade multiplier for the outside layer (null
    // running instance ⇒ 1, i.e. no fade). Also crossfade smoothly back in
    // when a suppressing finale with keepOutside=false is fading out.
    const releaseOutsideMul = releasing && !releasing.effectSequence?.keepOutside
      ? (window.TT_BEAMER_EFFECT_SEQUENCE?.presentationReleaseLevel?.(
        releasing, runningInstance ?? { id: "__outside__", scope: "global", outsideEffect: true }, nowEpochMs) ?? 1)
      : 1;
    const outsideFadeMul = window.TT_BEAMER_RUNTIME_ANIMATION_FADE
      .computeFadeMultiplier(runningInstance, now) * releaseOutsideMul;

    c.save();
    try {
      c.globalCompositeOperation = "source-over";
      c.globalAlpha = 1;
      c.filter = "none";
      const clipped = ctx.clipToOutsideShip(state.boardId);
      if (!clipped) {
        ctx.clearOutsideMp4PlaybackState(state.boardId);
        return;
      }
      if (selectedDefinition.assetType === "gif") {
        ctx.clearOutsideMp4PlaybackState(state.boardId);
        // Phase 58: outside-gif honors per-instance playback mode.
        const outsideGifMode = runningInstance?.playbackMode || selectedDefinition.playbackMode || "loop";
        const outsideGifDir = runningInstance?.playbackDirection || selectedDefinition.playbackDirection || "forward";
        const frame = ctx.getGifPlaybackFrame(selectedDefinition.assetRef, timeline.timeline, outsideGifMode, outsideGifDir);
        // Phase 58 Wave 2.5: cleanup for outside-gif play-once-disappear.
        if (outsideGifMode === "play-once-disappear" && runningInstance) {
          const totalSec = ctx.getGifPlaybackTotalDurationSec?.(selectedDefinition.assetRef) || 0;
          ctx.maybeDispatchPlaybackCleanup?.(runningInstance, { hasReachedEnd: totalSec > 0 && timeline.timeline >= totalSec });
        }
        if (frame) {
          c.globalAlpha = Math.min(1, ctx.clampOutsideIntensity(effectiveIntensity) *
            (Number.isFinite(effectiveOpacity) ? effectiveOpacity : 1) * outsideFadeMul);
          if (boost.intensity > 1) c.filter = `brightness(${boost.intensity})`;
          c.drawImage(frame, 0, 0, ctx.canvas.width, ctx.canvas.height);
        }
        return;
      }
      if (selectedDefinition.assetType === "mp4") {
        // Phase 58 Wave 3.6: cache by BASE assetRef; swap src in-place
        // on phase transitions via expectedSrcUrl.
        const outsideMp4Phase = runningInstance?.playbackPhase || "forward";
        // Phase 58 Wave 3.7i: frozen instances paint exclusively from
        // the fallback canvas (see room-mp4 path comment).
        const outsideMp4IsFrozen = outsideMp4Phase === "frozen-last" || outsideMp4Phase === "frozen-first";
        const outsideMp4UseReverseUrl = outsideMp4Phase === "reverse" || outsideMp4Phase === "frozen-first";
        const outsideMp4ExpectedSrcUrl = ctx.resolveMp4AssetUrlForDirection?.(selectedDefinition.assetRef, outsideMp4UseReverseUrl ? "reverse" : "forward") || selectedDefinition.assetRef;
        const outsideMp4Mode = runningInstance?.playbackMode || selectedDefinition.playbackMode || "loop";
        const videoEntry = ctx.getOutsideVideoElement(selectedDefinition.assetRef, {
          instanceId: runningInstance?.id,
          playbackMode: outsideMp4Mode,
        });
        if (videoEntry?.video) {
          const video = videoEntry.video;
          const targetRate = Math.max(0.15, Math.min(4, ctx.clampOutsideSpeed(effectiveSpeed) * state.animationSpeed * boost.speed));
          const outsideMp4IsBoomerang = outsideMp4Mode === "boomerang";
          const outsideMp4Forward = outsideMp4IsBoomerang ? ctx.resolveMp4AssetUrlForDirection?.(selectedDefinition.assetRef, "forward") || selectedDefinition.assetRef : null;
          const outsideMp4Reverse = outsideMp4IsBoomerang ? ctx.resolveMp4AssetUrlForDirection?.(selectedDefinition.assetRef, "reverse") : null;
          const playbackState = ctx.ensureOutsideMp4Playback(video, {
            boardId: state.boardId,
            lifecycleKey: outsideLifecycleKey,
            assetRef: selectedDefinition.assetRef,
            expectedSrcUrl: outsideMp4ExpectedSrcUrl,
            targetRate,
            // Phase 58: outside mp4 reads playbackMode from the running
            // animation when available; falls back to definition for
            // preview paths.
            playbackMode: outsideMp4Mode,
            boomerangForwardSrc: outsideMp4Forward,
            boomerangReverseSrc: outsideMp4Reverse,
            instanceId: runningInstance?.id || '',
            playbackPhase: outsideMp4Phase,
          });
          const canRefreshFrame = !playbackState.hasVisibleFrame || (!outsideMp4IsFrozen && (
            ctx.hasNewDecodedFrame(playbackState)
            || (!ctx.isRvfcFresh(playbackState) && ctx.shouldDrawOutsideMp4Now(playbackState))
          ));
          const captured = canRefreshFrame && ctx.captureOutsideMp4FallbackFrame(playbackState, video);
          c.globalAlpha = Math.min(1, ctx.clampOutsideIntensity(effectiveIntensity) *
            (Number.isFinite(effectiveOpacity) ? effectiveOpacity : 1) * outsideFadeMul);
          if (boost.intensity > 1) c.filter = `brightness(${boost.intensity})`;
          // Both current and held frames use the same compositing path.
          // Room effects can keep updating while the decoder seeks or stalls.
          const painted = ctx.drawOutsideMp4FallbackFrame(playbackState);
          ctx.recordMp4PaintDiag?.(playbackState, "outside-mp4", captured ? "live" : painted ? "fallback" : "no-frame");

          if (runningInstance) {
            ctx.maybeDispatchPlaybackCleanup?.(runningInstance, { hasReachedEnd: Boolean(video.ended) });
            ctx.maybeTransitionPlaybackPhase?.(runningInstance, video, playbackState);
          }
          ctx.maybeWrapOutsideMp4Loop(video, playbackState);
        } else {
          ctx.clearOutsideMp4PlaybackState(state.boardId);
        }
        return;
      }
      ctx.clearOutsideMp4PlaybackState(state.boardId);
      const codedEffectType = ctx.resolveOutsideCodedEffectType(selectedDefinition.assetRef);
      // Coded backdrops span the canvas, with paint clipped to the configured Outside areas.
      const outsideRegionMetrics = ctx.getOutsideRegionMetrics(state.boardId);
      const intensity = codedEffectType === "outside-space" ? effectiveIntensity : effectiveIntensity * boost.intensity;
      ctx.drawEffectVisual(codedEffectType, timeline.timeline, intensity, null, outsideRegionMetrics, {
        ...buildScopedCodedEffectOptions(selectedDefinition, runningInstance, { fadeMul: outsideFadeMul }),
        outsideMode: effectiveMode,
        outsideSpeed: effectiveSpeed,
        outsideIntensityBoost: boost.intensity,
        outsideDirection: effectiveDirection,
      });
    } finally {
      c.restore();
    }
  }

  // Phase 58 Wave 3.2: track instance ids that were alive last frame so
  // we can release their per-instance video cache entries when they
  // disappear (stopAnimation, board switch, clear-all, room-not-found).
  let _previousInstanceIdsSeen = new Set();
  // Phase 58 Wave 3.7d (2026-06-05): track last-seen timestamp per
  // instance id. With 4+ rapid concurrent triggers the server processes
  // trigger-room mutations one at a time, each broadcasting a snapshot
  // that wholesale-replaces state.runningAnimations. Locally-just-
  // pushed animations momentarily vanish from the snapshot until the
  // server catches up → release fired → video element destroyed →
  // next snapshot brings the id back → fresh element + load() →
  // operator UAT "wild flicker bei 4+ Animationen". Defer release
  // until an id is absent for a sustained grace window.
  const _instanceLastSeenAtMs = new Map();
  const INSTANCE_RELEASE_GRACE_MS = 500;

  function pruneFinishedAnimations(now) {
    const state = ctx.state;
    const before = state.runningAnimations.length;
    state.runningAnimations = state.runningAnimations.filter((anim) => {
      if (anim.scope === "cluster") {
        return true;
      }
      if (anim.scope === "room") {
        const board = ctx.getBoard(anim.boardId);
        const hasRoom = board.rooms.some((room) => room.id === anim.roomId);
        if (!hasRoom) {
          return false;
        }
      }
      if (anim.hold || anim.durationMs === null) {
        return true;
      }
      return now - anim.startedAt < anim.durationMs;
    });
    const activeRoomByCluster = new Map();
    for (const anim of state.runningAnimations) {
      if (anim.scope !== "room" || !anim.parentClusterRunId) {
        continue;
      }
      if (!activeRoomByCluster.has(anim.parentClusterRunId)) {
        activeRoomByCluster.set(anim.parentClusterRunId, []);
      }
      activeRoomByCluster.get(anim.parentClusterRunId).push(anim);
    }
    for (const anim of state.runningAnimations) {
      if (anim.scope !== "cluster") {
        continue;
      }
      const members = activeRoomByCluster.get(anim.id) ?? [];
      if (members.length === 0) {
        continue;
      }
      anim.memberAnimationIds = members.map((entry) => entry.id);
      anim.memberRoomIds = members.map((entry) => entry.roomId);
    }

    if (before !== state.runningAnimations.length) {
      ctx.stopSoundsForInactiveAnimations();
      ctx.renderRunningAnimationsList();
      ctx.refreshGlobalButtons();
    }
    // Phase 58 Wave 3.7d (2026-06-05): release per-instance mp4 video
    // elements WITH GRACE PERIOD. Wholesale snapshot replacement on
    // multi-trigger races can transiently omit valid instances; immediate
    // release destroys their video elements and the next snapshot
    // re-creates them, causing the operator-reported flicker. Only
    // release after 500ms of sustained absence.
    const currentIds = new Set(state.runningAnimations.map((anim) => anim.id));
    const nowReleaseMs = performance.now();
    for (const id of currentIds) {
      _instanceLastSeenAtMs.set(id, nowReleaseMs);
    }
    for (const [id, lastSeenMs] of Array.from(_instanceLastSeenAtMs.entries())) {
      if (currentIds.has(id)) continue;
      if (nowReleaseMs - lastSeenMs > INSTANCE_RELEASE_GRACE_MS) {
        // Phase 58 Wave 3.7i: permanent diagnostic (operator request) —
        // logs the release decision so any subsequent [58] release-video
        // / Firefox "Ungültige URI" line is attributable. Fires once per
        // disappeared instance.
        console.warn("[58] prune-release", JSON.stringify({
          id,
          msSinceSeen: Math.round(nowReleaseMs - lastSeenMs),
        }));
        ctx.releaseMp4VideoElementsForInstance?.(id);
        _instanceLastSeenAtMs.delete(id);
      }
    }
    _previousInstanceIdsSeen = currentIds;
    if (
      state.roomDraft.editTargetId &&
      !state.runningAnimations.some((anim) => anim.id === state.roomDraft.editTargetId)
    ) {
      ctx.clearRoomDraftEditTarget();
    }
  }

  // The operator dashboard renders a monitoring preview; /ssr and /output
  // keep their own cap (setFrameRateCap from the stream publisher).
  function effectiveFrameIntervalMs() {
    if (ctx.getOutputRole?.() === ctx.OUTPUT_ROLE_FINAL || ctx.state?.alignMode) return frameIntervalMs;
    const previewFps = Number(ctx.state?.dashboardPreview?.maxFps) || 0;
    return previewFps > 0 ? Math.max(frameIntervalMs, 1000 / previewFps) : frameIntervalMs;
  }

  function draw(now) {
    if (now + 2.5 < nextRenderAt) {
      requestAnimationFrame(draw);
      return;
    }
    const intervalMs = effectiveFrameIntervalMs();
    nextRenderAt = intervalMs > 0 ? Math.max(nextRenderAt + intervalMs, now + intervalMs * 0.5) : 0;

    const state = ctx.state;
    const c = ctx.canvasCtx;
    const canvas = ctx.canvas;
    const frameStart = performance.now();
    try {
      state.runtimePerf.frameIndex = (Number(state.runtimePerf.frameIndex) || 0) + 1;
      if (state.mobilePerf.lastFrameAt !== null) {
        const frameDelta = now - state.mobilePerf.lastFrameAt;
        if (Number.isFinite(frameDelta) && frameDelta > 0 && frameDelta < 1000) {
          state.mobilePerf.frameDeltaSamples.push(frameDelta);
          if (state.mobilePerf.frameDeltaSamples.length > 900) {
            state.mobilePerf.frameDeltaSamples.shift();
          }
        }
      }
      state.mobilePerf.lastFrameAt = now;

      if (state.mobilePerf.pendingTriggerAt !== null) {
        const latency = now - state.mobilePerf.pendingTriggerAt;
        if (Number.isFinite(latency) && latency >= 0 && latency < 1500) {
          state.mobilePerf.triggerLatencySamples.push(latency);
          if (state.mobilePerf.triggerLatencySamples.length > 200) {
            state.mobilePerf.triggerLatencySamples.shift();
          }
        }
        state.mobilePerf.pendingTriggerAt = null;
      }

      // Tick loading overlay BEFORE any rendering so it always
      // runs, even during heavy interaction early returns.
      tickLoadingOverlay();

      c.clearRect(0, 0, canvas.width, canvas.height);
      paintedObjects = false;
      objectViewport = null;
      if (objectCanvas && objectCanvasDirty) {
        objectCanvas.getContext("2d").clearRect(0, 0, objectCanvas.width, objectCanvas.height);
        objectCanvasDirty = false;
      }
      pruneFinishedAnimations(now);
      // Pause the render pipeline while a touch gesture or polygon drag is
      // active. Recovers 20–40 ms / frame on mobile and removes drag lag.
      // (See heavy-interaction guards in runtime-polygon-drag-support.)
      if (ctx.isHeavyInteractionActive()) {
        ctx.recordRuntimeFrameCost(performance.now() - frameStart);
        return;
      }
      queueHyperspaceWarmup(state.boardId, canvas);
      queueShipBreakupWarmup(state.boardId, canvas);
      const fx = window.TT_BEAMER_EFFECT_SEQUENCE;
      const nowEpochMs = Date.now();
      const presentation = fx?.presentationFor(state.runningAnimations, state.boardId, nowEpochMs);
      const releasing = !presentation
        ? fx?.releasingPresentationFor?.(state.runningAnimations, state.boardId, nowEpochMs)
        : null;
      const outage = state.runningAnimations.find(item => item.boardId === state.boardId &&
        item.effectSequence?.kind === "power-outage" && item.startedAtEpochMs <= nowEpochMs &&
        (item.hold || !Number.isFinite(item.durationMs) || nowEpochMs < item.startedAtEpochMs + item.durationMs));
      const presentationAgeMs = presentation ? nowEpochMs - presentation.startedAtEpochMs : 0;
      const keepOutside = presentation?.effectSequence?.keepOutside === true ||
        ctx.isOutsideAnimationType?.(presentation?.type, state.boardId);
      const fading = presentation && presentationAgeMs < fx.powerFadeEnd(presentation.effectSequence);
      if (presentation && !fading && presentation.id !== pausedPresentationId) {
        ctx.pauseAnimationVideos({ includeOutside: !keepOutside });
        pausedPresentationId = presentation.id;
      } else if (!presentation) {
        pausedPresentationId = undefined;
      }
      const activeFinale = presentation ?? releasing;
      const retained = activeFinale
        ? state.runningAnimations.filter(item => item !== activeFinale && fx.retainsAnimation(activeFinale, item)) : [];
      const visibleAnimations = presentation
        ? [...(fading ? state.runningAnimations.filter(item => item !== presentation && !retained.includes(item)) : []),
          presentation, ...retained]
        : releasing
          ? [...state.runningAnimations.filter(item => item !== releasing && !retained.includes(item)),
            releasing, ...retained]
          : state.runningAnimations;
      if (!presentation || keepOutside) {
        const outsidePresentation = presentation ?? fx?.presentationFor(state.runningAnimations, state.boardId, nowEpochMs,
          animation => animation.effectSequence?.kind === "hyperspace-jump" && animation.effectSequence.keepOutside);
        drawOutsideFxLayer(now, outsidePresentation, nowEpochMs, releasing);
      }

      // Order-invariant room layering:
      // When ≥ 2 animations (any type) run in the same (board, room), switch
      // to additive composite ('lighter') so draw order cannot occlude.
      // Single-animation rooms keep the default source-over blend.
      const roomConcurrencyByKey = new Map();
      // Phase 57 v1.1.7 (2026-06-02): Bug B — parallel count for
      // inside-animation presence per board so room+inside concurrent
      // can also lift to "lighter" (operator-confirmed regression: an
      // inside animation drawn AFTER a room animation opaquely covers
      // the room region). Inside animations have scope === "global"
      // AND are NOT in the board's outside-fx profile.
      const insideAnimationCountByBoard = new Map();
      const roomAnimationCountByBoard = new Map();
      const roomAnimationReplacements = new Map();
      for (const entry of visibleAnimations) {
        const boardId = typeof entry?.boardId === "string" ? entry.boardId : "";
        if (entry?.scope === "room") {
          const roomId = typeof entry.roomId === "string" ? entry.roomId : "";
          if (!roomId) continue;
          const key = `${boardId}::${roomId}`;
          const definition = state.roomFxByBoard?.[boardId]?.animations?.find(def => def.id === entry.type);
          const replacementId = entry.replacesAnimationId ?? definition?.replacesAnimationId;
          if (replacementId && !shouldSkipNotYetStartedAnimation(entry, now)) {
            const replaced = `${key}::${replacementId}`;
            const amount = window.TT_BEAMER_RUNTIME_ANIMATION_FADE.computeFadeMultiplier(entry, now);
            roomAnimationReplacements.set(replaced, Math.max(amount, roomAnimationReplacements.get(replaced) ?? 0));
          }
          roomConcurrencyByKey.set(key, (roomConcurrencyByKey.get(key) || 0) + 1);
          roomAnimationCountByBoard.set(boardId, (roomAnimationCountByBoard.get(boardId) || 0) + 1);
        } else if (entry?.scope === "cluster") {
          // Cluster animations expand to multiple room draws; count as room presence
          roomAnimationCountByBoard.set(boardId, (roomAnimationCountByBoard.get(boardId) || 0) + 1);
        } else if (entry?.scope === "global") {
          // global covers both inside and outside; only count inside here
          if (!ctx.isOutsideAnimationType?.(entry.type, boardId || ctx.state.boardId)
              && entry.type !== "outside-space") {
            insideAnimationCountByBoard.set(boardId, (insideAnimationCountByBoard.get(boardId) || 0) + 1);
          }
        }
      }
      state.runtimePerf.roomConcurrencyByKey = roomConcurrencyByKey;
      state.runtimePerf.insideAnimationCountByBoard = insideAnimationCountByBoard;
      state.runtimePerf.roomAnimationCountByBoard = roomAnimationCountByBoard;
      state.runtimePerf.roomAnimationReplacements = roomAnimationReplacements;

      // Phase 58 Wave 3.9j: prune fade-in render anchors to the live running
      // set so the fade module's per-id anchor Map stays bounded and a
      // removed/finished instance can never re-fade from a stale anchor.
      window.TT_BEAMER_RUNTIME_ANIMATION_FADE.pruneFadeInAnchors(state.runningAnimations);

      const failedAnimationIds = [];
      let renderedCount = 0;
      const maxRenderAnimationsPerFrame = Math.max(1, Number(state.runtimePerf.maxRenderAnimationsPerFrame) || 96);
      for (const anim of visibleAnimations) {
        if (ctx.shouldCoalesceNonCriticalAnimation(anim)) {
          continue;
        }
        if (!ctx.isRenderCriticalAnimation(anim) && renderedCount >= maxRenderAnimationsPerFrame) {
          continue;
        }
        const ok = drawAnimationSafely(anim, now, presentation, presentationAgeMs, outage, nowEpochMs, releasing);
        renderedCount += 1;
        if (!ok) {
          failedAnimationIds.push(anim.id);
        }
      }

      if (failedAnimationIds.length > 0) {
        state.runningAnimations = state.runningAnimations.filter(
          (anim) => !failedAnimationIds.includes(anim.id),
        );
        ctx.renderRunningAnimationsList();
        ctx.refreshGlobalButtons();
        ctx.triggerFeedback.textContent =
          "Status: faulty animation isolated, render timer continues";
      }

      const isFinalOutput = ctx.getOutputRole() === ctx.OUTPUT_ROLE_FINAL;
      window.TT_BEAMER_MR_JACK_SCENE?.draw(c, {
        boardId: state.boardId,
        width: canvas.width,
        height: canvas.height,
        now,
        output: isFinalOutput,
      });
      const activeBoard = ctx.getBoard(state.boardId);
      window.TT_BEAMER_PLATFORM_OVERLAY?.drawBoardPlatformOverlays?.(c, activeBoard, {
        boardId: state.boardId,
        width: canvas.width,
        height: canvas.height,
        now,
        output: isFinalOutput,
      });

      window.TT_BEAMER_ADDON_CANVAS?.drawOverlays?.(c, {
        boardId: state.boardId,
        board: activeBoard,
        width: canvas.width,
        height: canvas.height,
        now,
        output: isFinalOutput,
        alignMode: Boolean(state.alignMode),
      });

      window.TT_BEAMER_XENO_HUD?.drawBoardHighlights?.(c, activeBoard, {
        width: canvas.width,
        height: canvas.height,
        now,
      });

      const hasAddonHud = Boolean(window.TT_BEAMER_ADDON_CANVAS?.hasActiveHud?.(state.boardId));
      if (isFinalOutput && (window.TT_BEAMER_XENO_HUD?.isHudActive?.() || window.TT_BEAMER_PLATFORM_HUD?.isHudActive?.() || hasAddonHud)) {
        // Composite Xeno, Platform & Add-on HUDs into the single off-DOM overlay canvas on /ssr
        // so Windows DirectComposition / TabCapture sees only one output canvas.
        const ow = window.innerWidth;
        const oh = window.innerHeight;
        if (!objectCanvas) objectCanvas = document.createElement("canvas");
        if (objectCanvas.width !== ow) objectCanvas.width = ow;
        if (objectCanvas.height !== oh) objectCanvas.height = oh;
        const octx = objectCanvas.getContext("2d");
        if (!paintedObjects && octx) octx.clearRect(0, 0, ow, oh);
        if (octx && window.TT_BEAMER_XENO_HUD?.isHudActive?.() && window.TT_BEAMER_XENO_HUD.drawProjectorHud({
          now,
          output: true,
          uiView: state.uiView,
          alignMode: state.alignMode,
          targetContext: octx,
          targetWidth: ow,
          targetHeight: oh,
          board: activeBoard,
        })) {
          paintedObjects = true;
          objectCanvasDirty = true;
        }
        if (octx && window.TT_BEAMER_PLATFORM_HUD?.isHudActive?.() && window.TT_BEAMER_PLATFORM_HUD.drawProjectorHud({
          now,
          output: true,
          targetContext: octx,
          targetWidth: ow,
          targetHeight: oh,
          board: activeBoard,
        })) {
          paintedObjects = true;
          objectCanvasDirty = true;
        }
        if (octx && hasAddonHud && window.TT_BEAMER_ADDON_CANVAS.drawHud({
          now,
          output: true,
          alignMode: Boolean(state.alignMode),
          ctx: octx,
          width: ow,
          height: oh,
          boardId: state.boardId,
          board: activeBoard,
        })) {
          paintedObjects = true;
          objectCanvasDirty = true;
        }
      }

      const outputOverlayCanvas = (ctx.getOutputRole() === ctx.OUTPUT_ROLE_FINAL && paintedObjects && objectCanvas)
        ? objectCanvas
        : null;
      ctx.postDrawMeshWarp?.(canvas, c, outputOverlayCanvas);

      if (!isFinalOutput) {
        window.TT_BEAMER_XENO_HUD?.drawProjectorHud?.({
          now,
          output: false,
          uiView: state.uiView,
          alignMode: state.alignMode,
          board: ctx.getBoard(state.boardId),
        });
        window.TT_BEAMER_PLATFORM_HUD?.drawProjectorHud?.({
          now,
          output: false,
          board: ctx.getBoard(state.boardId),
        });
      }

      // Blit each cluster animation's first member
      // room region into its pad canvas. Pads are off-stage DOM
      // elements that mirror the cluster's rendered animation as a
      // miniature room. Runs only on dashboard (control role); /output/
      // doesn't render the rail at all.
      if (ctx.getOutputRole() !== ctx.OUTPUT_ROLE_FINAL) {
        window.TT_BEAMER_RUNTIME_DRAW_LOOP_CLUSTER_PADS.drawClusterPadCanvases(now);
      }

      if (
        ctx.getOutputRole() !== ctx.OUTPUT_ROLE_FINAL
        && now - lastListRenderAt > 500
        && !ctx.isRunningListInteractionActive()
      ) {
        ctx.renderRunningAnimationsList();
        lastListRenderAt = now;
      }
      ctx.recordRuntimeFrameCost(performance.now() - frameStart);
    } finally {
      requestAnimationFrame(draw);
    }
  }

  // Loading overlay dismiss — runs once per draw frame.
  // Waits for the first server snapshot to be applied (which may trigger
  // a board switch), then dismisses once the board image is loaded.
  // On desktop the server responds fast (<200ms) so this adds minimal delay.
  // On mobile the server snapshot triggers a board switch → new image loads.
  function tickLoadingOverlay() {
    const state = ctx.state;
    const loading = state._loading;
    if (!loading || loading.dismissed) return;
    const overlay = loading.overlay;
    if (!overlay) { loading.dismissed = true; return; }

    const boardImage = ctx.boardImage;
    const currentSrc = boardImage?.src || "";
    const imageLoaded = boardImage && boardImage.complete && boardImage.naturalWidth > 0;

    // If src changed, a board switch is happening — wait for new image
    if (currentSrc !== loading.lastSeenSrc) {
      loading.lastSeenSrc = currentSrc;
      loading.stableFrames = 0;
      return;
    }

    // Wait for server snapshot first — it may switch the board
    const serverReady = ctx.liveSync?.firstServerSnapshotApplied === true;
    if (!serverReady) return;

    if (!imageLoaded) return;

    // Phase 30 B1 h8: hold loading-overlay until additional boot conditions
    // settle. Without these checks, /output/ briefly shows: (a) wrong board
    // (state.boardId !== snapshot's selectedBoard); (b) rooms without
    // outside-FX (mp4 not yet loaded); (c) white flash from GL canvas
    // first display:block; (d) brief 2D-fallback streifen before GL stabilizes.
    // The overlay should cover ALL of those transitions and reveal only the
    // steady end-state.

    // (1) Board switch fully applied: state.boardId matches snapshot's
    //     selectedBoard if any.
    const snapshotBoard =
      typeof ctx.state?.selectedBoard === "string" && ctx.state.selectedBoard
        ? ctx.state.selectedBoard
        : ctx.state.boardId;
    if (state.boardId !== snapshotBoard) return;

    // (2) Outside-FX in steady state. If outside is enabled with mp4
    //     selected, wait until the video element is decode-ready
    //     (readyState >= 2) before dismissing — otherwise user sees
    //     a white flash when the mp4 first paints.
    try {
      const outside = ctx.getOutsideFxProfile?.(state.boardId);
      if (outside?.enabled) {
        const def = ctx.getSelectedOutsideAnimationDefinition?.(state.boardId);
        if (def?.assetType === "mp4" && typeof def.assetRef === "string") {
          const videoEntry = ctx.getOutsideVideoElement?.(def.assetRef);
          const video = videoEntry?.video;
          if (!video || video.readyState < 2 || !(Number(video.videoWidth) > 0)) {
            return;
          }
        }
        if (def?.assetType === "gif" && typeof def.assetRef === "string") {
          const gifApi = window.TT_BEAMER_RUNTIME_GIF_PLAYBACK;
          const gifEntry = gifApi?.getGifPlaybackCacheEntry?.(def.assetRef);
          if (!gifEntry || gifEntry.status !== "ready") return;
        }
      }
    } catch (_) { /* if outside accessors throw, fall through */ }

    // (3) Wait for ≥3 stable frames AFTER all the above conditions become
    //     true. Each tickLoadingOverlay call increments; resets when src
    //     changes. This buffers the GL canvas first display:block + the
    //     potential GL context reinit white-flash window into the still-
    //     covered overlay region. ~50ms at 60fps.
    loading.stableFrames = (loading.stableFrames || 0) + 1;
    if (loading.stableFrames < 3) return;

    // All conditions settled — dismiss with a short fade (200ms instead
    // of 500ms; the system is genuinely ready, no need for slow fade).
    loading.dismissed = true;
    overlay.style.transition = "opacity 0.2s ease, visibility 0.2s ease";
    overlay.classList.add("is-hidden");
    overlay.addEventListener("transitionend", () => overlay.remove(), { once: true });
  }

  function startDrawLoop() {
    requestAnimationFrame(draw);
  }

  function setFrameRateCap(fps) {
    frameIntervalMs = Number.isFinite(fps) && fps > 0 ? 1000 / fps : 0;
    nextRenderAt = 0;
  }

  window.TT_BEAMER_RUNTIME_DRAW_LOOP = {
    init,
    setFrameRateCap,
    drawRoomComposition,
    drawInsideGlobalVisual,
    drawAnimation,
    drawAnimationSafely,
    drawOutsideFxLayer,
    pruneFinishedAnimations,
    draw,
    startDrawLoop,
  };
})();
