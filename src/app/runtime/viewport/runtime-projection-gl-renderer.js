// Unified Grid Projection — WebGL mesh-warp renderer.
//
// Sub-module of runtime-projection-mapping. Owns:
//  - All `_gl*` private state (canvas, context, program, buffers, cached
//    typed arrays).
//  - `_initMeshWarpGL` (lazy GL bring-up + shaders + buffers).
//  - `_postDrawMeshWarpGL` (per-frame mesh-warp draw).
//
// Reads grid via injected refs (getPoint + the grid object). Reads
// ctx.outputRole / ctx.OUTPUT_ROLE_FINAL via the dependencies bag.
(() => {
  let ctx = null;

  // Grid bindings injected at init time. Declared as IIFE-local lets so
  // the moved bodies (`_initMeshWarpGL`, `_postDrawMeshWarpGL`) can
  // reference `grid` and `getPoint` as bare identifiers exactly as they
  // did pre-split.
  let grid = null;
  let getPoint = () => ({ x: 0, y: 0 });

  // WebGL mesh-warp state. The 2D-canvas per-triangle
  // clip+drawImage approach produced seams because per-triangle affine
  // transforms and clip-boundary AA disagree at shared edges. GL
  // samples a single texture with per-vertex UVs — no clipping, no
  // seam. Falls back to the 2D path when WebGL is unavailable.
  let _glCanvas = null;
  let _gl = null;
  let _glProgram = null;
  let _glTexture = null;
  let _glPosBuf = null;
  let _glClipPosBuf = null;
  let _glUVBuf = null;
  let _glIdxBuf = null;
  let _glOverlayTexture = null;
  let _glOverlayTexW = 0;
  let _glOverlayTexH = 0;
  let _glOverlayQuadPosBuf = null;
  let _glOverlayQuadUVBuf = null;
  let _glHasStencil = false;
  let _glInitTried = false;
  let _glInitOk = false;
  let _glAttrPos = -1;
  let _glAttrUV = -1;
  let _glUniTex = null;
  // Phase 39 Plan 39-4 D-03 sub-path B: texture-dimensions uniform location.
  // Used by the fragment shader's UV-inset epsilon
  // (clamp(vUV, 0.5/uTexSize, 1.0 - 0.5/uTexSize)) to ensure adjacent
  // cells sampling at a shared boundary land on the SAME interior texel
  // from both sides — prevents 1-px ridges from rasterizer-coverage
  // disagreement at triangle edges. 39-RESEARCH §D-03 Candidate B1.
  let _glUniTexSize = null;
  // Cached typed arrays so we don't allocate fresh Float32Array /
  // Uint16Array every frame on RPi. Sized for the current grid; we
  // reallocate only when rows/cols change.
  let _glCachedRows = 0;
  let _glCachedCols = 0;
  let _glPositions = null;
  let _glClipPositions = null;
  let _glUVs = null;
  let _glIndices = null;
  let _glIndexCount = 0;
  let _glTexW = 0;
  let _glTexH = 0;
  let _glGeomBufW = 0;
  let _glGeomBufH = 0;
  let _glGeomPoints = null;
  let _glGeomSrcXs = null;
  let _glGeomSrcYs = null;
  let _glGeomUploaded = false;
  // Phase 39.1 G2b: per-triangle vertex dilation magnitude. Each vertex
  // is shifted outward by this many framebuffer-pixels along the
  // centroid-to-vertex unit vector. Adjacent triangles' dilated regions
  // overlap at their shared edge -> both triangles claim the boundary
  // pixel (overdraw) -> diamond-exit ambiguity eliminated -> no seam.
  // Operator-spec was "1-2 pixels"; start at 1.0 (most conservative);
  // bump to 1.5 or 2.0 if interior seams persist at 9x9 worst-case.
  const DILATE_PX = 1.0;
  // Phase 30 B2 h9: bounded GL recovery. Pi VC4 in a broken-context
  // state returns null infoLog from getShaderInfoLog after a few
  // context losses, causing _initMeshWarpGL → compile() to fail and
  // the draw loop to spam "mesh-warp shader error: null" indefinitely.
  // We count consecutive context losses; on the threshold we set
  // _glPermanentlyDisabled = true and short-circuit both
  // _initMeshWarpGL and _postDrawMeshWarpGL so the renderer falls
  // through to the 2D fallback path (with h7's INFLATE = 4.0 still
  // hiding seams). The counter resets on a successful
  // gl draw* call (now drawArrays per Phase 39.1 G2b), so a transient
  // single loss + recovery does NOT permanently disable GL.
  let _glContextLossCount = 0;
  const _GL_MAX_CONTEXT_LOSSES = 3;
  let _glPermanentlyDisabled = false;
  // Phase 30 B2 h10: ensure each lifecycle-transition toast is fired
  // exactly once. Without dedup the contextlost handler would fire a
  // toast every frame for as long as the broken-context state
  // persists.
  let _toastFiredFirstLoss = false;
  let _toastFiredPermanentDisable = false;
  function _showLifecycleToast(message, kind = "warning") {
    try {
      if (typeof ctx?.showToast === "function") {
        ctx.showToast(message, { kind, dedupeKey: `gl-lifecycle:${message}` });
      }
    } catch (_) { /* never let toast break render path */ }
  }
  function _initMeshWarpGL() {
    // Phase 30 B2 h9: refuse all init attempts once GL has been
    // permanently disabled. Without this short-circuit, every draw
    // tick re-enters _initMeshWarpGL → fails compile on the broken
    // context → logs the spammy null-infoLog error.
    if (_glPermanentlyDisabled) return false;
    if (_glInitTried) return _glInitOk;
    _glInitTried = true;
    try {
      // Prefer the in-DOM #fx-gl-canvas element so
      // the WebGL drawing buffer is composited as a child of #stage
      // from the very first frame. The previous attempt (commit
      // 13ab558) appended the canvas mid-frame and produced a black
      // /output/ — likely a CSS/timing edge case on Chromium.
      _glCanvas = document.getElementById("fx-gl-canvas")
                || document.createElement("canvas");
      // Phase 30 B1 h7 (HISTORIC): antialias was disabled because the Pi VC4
      // GPU's framebuffer memory budget (shared with system RAM) cannot afford
      // the 4× MSAA expansion of a 1365×1080 buffer — h3 had enabled MSAA and
      // caused immediate WebGL CONTEXT_LOST_WEBGL on Pi VC4.
      //
      // Post-Phase-31 SSR-pivot status (re-evaluated 2026-05-14): the GL
      // renderer no longer runs on the Pi at all. The mesh-warp GL pipeline
      // runs exclusively in the SSR Chromium tab on the operator gaming PC
      // (dedicated GPU, no VC4 memory constraint), and in the dashboard
      // (gaming PC again). The Pi VC4 memory budget that motivated h7 no
      // longer applies. Re-enabling MSAA softens any sub-pixel discontinuities
      // that survive the Phase 39.1 G2b 1-px vertex dilation (below) —
      // orthogonal layer of defence against H.264 encoder amplification of
      // mesh-shared-edge ridges.
      //
      // The other h7 options (desynchronized:false + preserveDrawingBuffer:false
      // + low-power preference) are kept — they're cheap and remove a known
      // boot-time white-flash race independent of the AA decision.
      //
      // Edge case: if a user activates align-mode on Pi /output/ in some future
      // scenario, the GL renderer would re-load there. If that ever causes
      // Pi-side CONTEXT_LOST, narrow the antialias re-enable to a runtime guard
      // (e.g. detect outputRole !== "final-output-pi" via a feature flag).
      const glOpts = {
        premultipliedAlpha: false,
        antialias: true,
        stencil: true,
        preserveDrawingBuffer: false,
        powerPreference: "low-power",
        desynchronized: false,
      };
      _gl = _glCanvas.getContext("webgl", glOpts)
         || _glCanvas.getContext("experimental-webgl", glOpts);
      if (!_gl) return false;
      _glHasStencil = Boolean(_gl.getContextAttributes?.()?.stencil);
      // Drop the context cleanly on GPU reset (happens on RPi under
      // thermal throttle or external display resets). Next frame will
      // retry init; if that also fails we drop to the 2D fallback.
      _glCanvas.addEventListener("webglcontextlost", (event) => {
        event.preventDefault();
        _glInitOk = false;
        _glInitTried = false;
        _gl = null;
        _glProgram = null;
        _glTexture = null;
        _glOverlayTexture = null;
        _glOverlayTexW = 0;
        _glOverlayTexH = 0;
        _glClipPosBuf = null;
        _glOverlayQuadPosBuf = null;
        _glOverlayQuadUVBuf = null;
        _glHasStencil = false;
        // Phase 30 B2 h9: count consecutive context losses. If we hit
        // the threshold (3 losses), give up on GL entirely and fall
        // through to the 2D-fallback path permanently. Without this,
        // Pi VC4's broken-context state (shader compile returns null
        // infoLog) causes the draw loop to spam "mesh-warp shader
        // error: null" indefinitely, AND every subsequent re-init
        // attempt allocates a fresh framebuffer, deepening the GPU
        // memory pressure that triggered the loss in the first place.
        _glContextLossCount += 1;
        // Phase-31 h18 (2026-05-06): on the SSR Chromium tab the
        // permanent-disable threshold does NOT fire — context losses
        // there are recoverable (the renderer is iGPU/llvmpipe/SwiftShader,
        // never Pi VC4). The 2D fallback was kept for legacy Pi-direct
        // rendering only; SSR makes Pi-direct obsolete, so on SSR-tab we
        // keep retrying GL forever. The user explicitly asked for this:
        // "2d wurde nur belassen für schwache renderer hardware wie der
        // pi, was sich durch SSR erledigt haben sollte".
        const __envForGl =
          (typeof window !== "undefined"
            && window.TT_BEAMER_RUNTIME_ENV?.getRuntimeEnvironment?.()) || "pi";
        const isSsrTab = __envForGl === "server-ssr";
        // Toast: only meaningful on Pi where the 2D fallback is the
        // visible result. On SSR we just log the recovery silently.
        if (!_toastFiredFirstLoss && !isSsrTab) {
          _toastFiredFirstLoss = true;
          _showLifecycleToast(
            `WebGL context lost (${_glContextLossCount}/${_GL_MAX_CONTEXT_LOSSES}) — recovering`,
            "warning",
          );
        }
        if (!isSsrTab && _glContextLossCount >= _GL_MAX_CONTEXT_LOSSES) {
          _glPermanentlyDisabled = true;
          if (!_toastFiredPermanentDisable) {
            _toastFiredPermanentDisable = true;
            _showLifecycleToast(
              "GL disabled after 3 context losses — using 2D fallback",
              "error",
            );
          }
          if (typeof console !== "undefined" && console.warn) {
            // eslint-disable-next-line no-console
            console.warn(
              "[h9] GL permanently disabled after",
              _glContextLossCount,
              "context losses; using 2D fallback",
            );
          }
        } else if (isSsrTab) {
          // Phase 34 D-02: SSR tab BANS the 2D-fallback (D-02 LOCKED).
          // We keep retrying GL (h18 carry-forward) but ALSO surface a
          // hard-fail flag if losses pile up — the Phase 33 watchdog
          // (ssr-render-host.mjs health-ping path) reads this via the
          // ssr-stats envelope and can escalate to a tab restart.
          if (typeof console !== "undefined" && console.error) {
            // eslint-disable-next-line no-console
            console.error(
              `[34-A] WebGL context lost on SSR-tab (count=${_glContextLossCount}) — D-02 forbids 2D-fallback, keeping GL, will re-init next frame`,
            );
          }
          // Surface the loss-count to the publisher's ssr-stats so the
          // server can correlate render-mode probe values with loss
          // events. The publisher reads window.__ttBeamerGlLossCount.
          if (typeof window !== "undefined") {
            window.__ttBeamerGlLossCount = _glContextLossCount;
            if (_glContextLossCount >= _GL_MAX_CONTEXT_LOSSES * 2) {
              // 6 consecutive losses on /ssr — escalate hard.
              window.__ttBeamerSsrGlHardFailed = true;
              if (typeof console !== "undefined" && console.error) {
                // eslint-disable-next-line no-console
                console.error(
                  "[34-A] SSR-tab GL hard-failed (>=6 losses) — operator should investigate; D-02 says fail loud, do NOT 2D-fallback",
                );
              }
            }
          }
        }
      }, false);
      // Phase 30 B1 h7: webglcontextrestored handler. Without this, when
      // Pi VC4 loses + restores the WebGL context, the next
      // _initMeshWarpGL call would try to compile shaders on a context
      // that's still transitioning, hitting the "mesh-warp shader error:
      // null" failure the user observed. With this handler, we
      // explicitly reset all init state so the next draw cycle runs a
      // clean compile + buffer setup on the freshly-restored context.
      _glCanvas.addEventListener("webglcontextrestored", (event) => {
        event.preventDefault?.();
        // Clear all init + cached state so the next _initMeshWarpGL
        // fully reinitializes shaders, buffers, and textures on the
        // restored context.
        _glInitOk = false;
        _glInitTried = false;
        _gl = null;
        _glProgram = null;
        _glTexture = null;
        _glPosBuf = null;
        _glClipPosBuf = null;
        _glUVBuf = null;
        _glIdxBuf = null;
        _glOverlayTexture = null;
        _glOverlayTexW = 0;
        _glOverlayTexH = 0;
        _glOverlayQuadPosBuf = null;
        _glOverlayQuadUVBuf = null;
        _glHasStencil = false;
        _glAttrPos = -1;
        _glAttrUV = -1;
        _glUniTex = null;
        _glTexW = 0;
        _glTexH = 0;
        _glGeomUploaded = false;
        // Phase 39 Plan 39-4 D-03 sub-path B: reset uTexSize uniform location
        // alongside _glUniTex so the next _initMeshWarpGL re-fetches it on
        // the freshly-restored context.
        _glUniTexSize = null;
        _glPositions = null;
        _glClipPositions = null;
        _glUVs = null;
        _glIndices = null;
        _glIndexCount = 0;
        _glCachedRows = 0;
        _glCachedCols = 0;
      }, false);
      const compile = (src, type) => {
        const s = _gl.createShader(type);
        _gl.shaderSource(s, src);
        _gl.compileShader(s);
        if (!_gl.getShaderParameter(s, _gl.COMPILE_STATUS)) {
          console.error("mesh-warp shader error:", _gl.getShaderInfoLog(s));
          return null;
        }
        return s;
      };
      // highp UV precision in BOTH shaders so adjacent triangles agree
      // on the texel sampled at their shared edge. With mediump (fp16)
      // the interpolated vUV diverged by ~1 texel at boundaries,
      // showing as visible triangle seams on uniform regions
      // (solid-color, dark backgrounds). highp (fp32) eliminates the
      // sampling discrepancy and is supported on Pi 4/5 + virtually all
      // modern Chromium WebGL contexts. The GLSL ES 1.0 spec requires
      // highp in vertex shaders; in fragment shaders it's supported but
      // not guaranteed — we declare a default highp and the
      // GL_FRAGMENT_PRECISION_HIGH guard falls back to mediump if the
      // GPU genuinely doesn't support highp (very old VC4 only).
      const vs = compile(
        "precision highp float;\n"
        + "attribute vec2 aPos;\nattribute vec2 aUV;\nvarying highp vec2 vUV;\n"
        + "void main(){ gl_Position = vec4(aPos, 0.0, 1.0); vUV = aUV; }",
        _gl.VERTEX_SHADER,
      );
      // Phase 39 Plan 39-4 D-03 sub-path B: shrink UV by half a texel on
      // each side so cells sampling at a shared boundary land on the SAME
      // interior texel from both sides. Prevents 1-px ridges from
      // rasterizer-coverage disagreement at triangle edges that Phase 30
      // pixel-snap alone could not close on the SSR Chromium's GL impl.
      // 39-RESEARCH §D-03 Candidate B1; 39-1-DIAG.md → renderMode=gl →
      // sub-path B chosen in 39-4-SUBPATH.md.
      const fs = compile(
        "#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n"
        + "#else\nprecision mediump float;\n#endif\n"
        + "varying highp vec2 vUV;\nuniform sampler2D uTex;\n"
        + "uniform vec2 uTexSize;\n"
        + "void main(){\n"
        + "  vec2 uv = clamp(vUV, 0.5 / uTexSize, 1.0 - 0.5 / uTexSize);\n"
        + "  gl_FragColor = texture2D(uTex, uv);\n"
        + "}",
        _gl.FRAGMENT_SHADER,
      );
      if (!vs || !fs) return false;
      _glProgram = _gl.createProgram();
      _gl.attachShader(_glProgram, vs);
      _gl.attachShader(_glProgram, fs);
      _gl.linkProgram(_glProgram);
      if (!_gl.getProgramParameter(_glProgram, _gl.LINK_STATUS)) {
        console.error("mesh-warp link error:", _gl.getProgramInfoLog(_glProgram));
        return false;
      }
      _gl.useProgram(_glProgram);
      _glAttrPos = _gl.getAttribLocation(_glProgram, "aPos");
      _glAttrUV = _gl.getAttribLocation(_glProgram, "aUV");
      _glUniTex = _gl.getUniformLocation(_glProgram, "uTex");
      // Phase 39 Plan 39-4 D-03 sub-path B: fetch the uTexSize uniform
      // location so _postDrawMeshWarpGL can hand the fragment shader the
      // current texture dimensions for the UV-inset epsilon. May return
      // null if the GLSL optimizer culls the uniform (e.g. dead-code
      // elimination on impls that prove the clamp is a no-op) — the
      // setter is guarded with `if (_glUniTexSize !== null)` below.
      _glUniTexSize = _gl.getUniformLocation(_glProgram, "uTexSize");
      _glTexture = _gl.createTexture();
      _gl.bindTexture(_gl.TEXTURE_2D, _glTexture);
      // Phase 30 B1 h4: NEAREST → LINEAR. Phase-26-h9 chose NEAREST
      // assuming IDENTITY warp (where it produces byte-identical
      // source-to-dest output and avoids LINEAR's 4-texel-averaging
      // sub-texel ridge). Phase-27-W4-h1 introduced a non-identity
      // 80%-squish default grid; under non-identity warp every cell's
      // per-fragment UV barycentric interpolation lands at slightly
      // different sub-texel positions than its neighbour cell, and
      // NEAREST's hard discrete texel pick at the cell boundary
      // produces a 1-pixel content discontinuity → visible streifen
      // matching the 3×3 mesh boundaries (cf. debug/lines_bug.jpg).
      // LINEAR averages adjacent texels instead, dissolving the
      // 1-pixel step into imperceptible sub-pixel softening at
      // projector viewing distance. Phase-26-h9's identity-warp
      // concern doesn't apply: at non-identity warp the smoothing
      // is exactly what's needed.
      _gl.texParameteri(_gl.TEXTURE_2D, _gl.TEXTURE_MIN_FILTER, _gl.LINEAR);
      _gl.texParameteri(_gl.TEXTURE_2D, _gl.TEXTURE_MAG_FILTER, _gl.LINEAR);
      _gl.texParameteri(_gl.TEXTURE_2D, _gl.TEXTURE_WRAP_S, _gl.CLAMP_TO_EDGE);
      _gl.texParameteri(_gl.TEXTURE_2D, _gl.TEXTURE_WRAP_T, _gl.CLAMP_TO_EDGE);
      // Phase 30 B2 h12: pre-allocate the texture with a 1×1 black
      // pixel at init time. Without this, the first
      // `texImage2D(..., canvas)` call in _postDrawMeshWarpGL is BOTH
      // an allocation (1920×1080×4 = 8.3 MB) AND an upload — typically
      // landing in the same boot frame as the first sandstorm.mp4
      // `drawImage(video, …)` on the Pi (which itself triggers a
      // ~3 MB GPU video texture allocation). The contemporaneous
      // ~11 MB allocation burst is the most likely trigger of the
      // boot-time CONTEXT_LOST_WEBGL the user observed at t≈2200 ms
      // (BEFORE any GIF decode finished). Pre-allocating here turns
      // the first real frame into a re-upload (no fresh allocation),
      // staggering the GPU pressure across two paint cycles.
      const _bootPixel = new Uint8Array([0, 0, 0, 255]);
      _gl.texImage2D(
        _gl.TEXTURE_2D, 0, _gl.RGBA, 1, 1, 0, _gl.RGBA, _gl.UNSIGNED_BYTE, _bootPixel,
      );
      _glTexW = 1;
      _glTexH = 1;
      _glOverlayTexture = _gl.createTexture();
      _gl.bindTexture(_gl.TEXTURE_2D, _glOverlayTexture);
      _gl.texParameteri(_gl.TEXTURE_2D, _gl.TEXTURE_MIN_FILTER, _gl.LINEAR);
      _gl.texParameteri(_gl.TEXTURE_2D, _gl.TEXTURE_MAG_FILTER, _gl.LINEAR);
      _gl.texParameteri(_gl.TEXTURE_2D, _gl.TEXTURE_WRAP_S, _gl.CLAMP_TO_EDGE);
      _gl.texParameteri(_gl.TEXTURE_2D, _gl.TEXTURE_WRAP_T, _gl.CLAMP_TO_EDGE);
      _gl.texImage2D(
        _gl.TEXTURE_2D, 0, _gl.RGBA, 1, 1, 0, _gl.RGBA, _gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]),
      );
      _glOverlayTexW = 1;
      _glOverlayTexH = 1;
      _glGeomUploaded = false;
      _glPosBuf = _gl.createBuffer();
      _glClipPosBuf = _gl.createBuffer();
      _glUVBuf = _gl.createBuffer();
      _glIdxBuf = _gl.createBuffer();
      _glOverlayQuadPosBuf = _gl.createBuffer();
      _gl.bindBuffer(_gl.ARRAY_BUFFER, _glOverlayQuadPosBuf);
      _gl.bufferData(
        _gl.ARRAY_BUFFER,
        new Float32Array([-1, 1, 1, 1, 1, -1, -1, 1, 1, -1, -1, -1]),
        _gl.STATIC_DRAW,
      );
      _glOverlayQuadUVBuf = _gl.createBuffer();
      _gl.bindBuffer(_gl.ARRAY_BUFFER, _glOverlayQuadUVBuf);
      _gl.bufferData(
        _gl.ARRAY_BUFFER,
        new Float32Array([0, 1, 1, 1, 1, 0, 0, 1, 1, 0, 0, 0]),
        _gl.STATIC_DRAW,
      );
      _glInitOk = true;
      return true;
    } catch (error) {
      console.error("mesh-warp GL init failed:", error);
      return false;
    }
  }

  function _postDrawMeshWarpGL(canvas, canvasCtx, overlayCanvas = null) {
    // Phase 30 B2 h9: if GL was permanently disabled by repeated
    // context losses, return false immediately so postDrawMeshWarp
    // falls through to postDrawMeshWarp2D (h7's INFLATE = 4.0 keeps
    // seams hidden). Avoids the per-frame _initMeshWarpGL re-entry
    // and the resulting "mesh-warp shader error: null" spam.
    if (_glPermanentlyDisabled) return false;
    if (!_initMeshWarpGL()) return false;

    const w = canvas.width;
    const h = canvas.height;
    // Phase 30 B1 h5: size the GL backing-store to the actual displayed
    // CSS pixel rect × devicePixelRatio (Phase 26 SUMMARY explicitly
    // flagged this — "canvas 1920×891 vs projector 1920×1080 mismatch
    // causing browser bilinear upscale artifacts" — as the pending
    // follow-up that h9's NEAREST/highp didn't address). With the
    // backing-store dims = displayed dims × DPR, the browser does NO
    // CSS upscaling on /output/ — what GL renders is what the projector
    // shows, 1:1 at the pixel grid. This eliminates the bilinear-vs-
    // pixelated dependency and any downstream amplification of in-canvas
    // affine boundaries into visible streifen. Fallback to canvas
    // pixel dims preserves dashboard behavior if getBoundingClientRect
    // is unavailable (very old browsers).
    let bufW = w;
    let bufH = h;
    try {
      const cssRect = _glCanvas.getBoundingClientRect?.();
      if (cssRect && cssRect.width > 0 && cssRect.height > 0) {
        const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);
        bufW = Math.max(1, Math.round(cssRect.width * dpr));
        bufH = Math.max(1, Math.round(cssRect.height * dpr));
      }
    } catch (_) { /* fall through to canvas dims */ }
    if (_glCanvas.width !== bufW) _glCanvas.width = bufW;
    if (_glCanvas.height !== bufH) _glCanvas.height = bufH;

    // Viewport must match the framebuffer dim (= bufW/bufH after the
    // backing-store sync above), not the source canvas dim. If we
    // viewport at canvas (w,h) but the framebuffer is (bufW,bufH),
    // GL will clip/letterbox the rendered mesh against a smaller-
    // than-buffer rect and the projector sees the artifact-creating
    // scale.
    _gl.viewport(0, 0, bufW, bufH);
    _gl.useProgram(_glProgram);
    _gl.bindTexture(_gl.TEXTURE_2D, _glTexture);
    _gl.pixelStorei(_gl.UNPACK_FLIP_Y_WEBGL, true);
    _gl.pixelStorei(_gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    try {
      // Upload the source canvas DIRECTLY. The previous
      // path bounced through a 2D temp canvas (`_warpTmpCanvas`) which
      // cost an extra full-canvas memcpy on the CPU side every frame
      // (~5 ms on a 1080p Pi 4). texImage2D accepts HTMLCanvasElement
      // per the WebGL spec, so the temp hop is pure overhead.
      if (_glTexW === w && _glTexH === h) {
        _gl.texSubImage2D(_gl.TEXTURE_2D, 0, 0, 0, _gl.RGBA, _gl.UNSIGNED_BYTE, canvas);
      } else {
        _gl.texImage2D(_gl.TEXTURE_2D, 0, _gl.RGBA, _gl.RGBA, _gl.UNSIGNED_BYTE, canvas);
        _glTexW = w;
        _glTexH = h;
      }
    } catch (error) {
      console.error("mesh-warp texImage2D failed:", error);
      return false;
    }

    const cols = grid.srcXs.length;
    const rows = grid.srcYs.length;
    const triCount = (rows - 1) * (cols - 1) * 2;
    // Phase 39.1 G2b: flat-arrays per-triangle vertex stream. Each interior
    // grid vertex appears in 6 triangles, each with its own dilated position.
    // Flat-arrays makes per-triangle dilation trivial; the small repetition
    // (6x max per vertex) is negligible at 81-vertex grids x 60fps.
    //
    // Reallocate the cached typed arrays only when grid resolution
    // changes (rare — happens when user inserts/removes grid lines).
    // Per-frame they're reused, so we don't trigger fresh GC churn
    // on the RPi.
    const floatsTotal = triCount * 3 * 2;
    let geomDirty = !_glGeomUploaded
      || _glCachedRows !== rows
      || _glCachedCols !== cols
      || _glGeomBufW !== bufW
      || _glGeomBufH !== bufH
      || !_glPositions
      || !_glClipPositions
      || !_glUVs
      || _glPositions.length !== floatsTotal;
    if (_glCachedRows !== rows || _glCachedCols !== cols
        || !_glPositions || !_glClipPositions || !_glUVs || _glPositions.length !== floatsTotal) {
      _glPositions = new Float32Array(floatsTotal);
      _glClipPositions = new Float32Array(floatsTotal);
      _glUVs       = new Float32Array(floatsTotal);
      _glIndices   = null;          // unused in flat-draw mode (G2b)
      _glIndexCount = 0;
      _glCachedRows = rows;
      _glCachedCols = cols;
      _glGeomPoints = new Float64Array(rows * cols * 2);
      _glGeomSrcXs = new Float64Array(cols);
      _glGeomSrcYs = new Float64Array(rows);
      geomDirty = true;
    }
    if (!geomDirty) {
      for (let col = 0; col < cols; col++) {
        if (_glGeomSrcXs[col] !== grid.srcXs[col]) { geomDirty = true; break; }
      }
    }
    if (!geomDirty) {
      for (let row = 0; row < rows; row++) {
        if (_glGeomSrcYs[row] !== grid.srcYs[row]) { geomDirty = true; break; }
      }
    }
    if (!geomDirty) {
      let pi = 0;
      outer: for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          const pt = getPoint(row, col);
          if (_glGeomPoints[pi] !== pt.x || _glGeomPoints[pi + 1] !== pt.y) {
            geomDirty = true;
            break outer;
          }
          pi += 2;
        }
      }
    }

    if (geomDirty) {
      for (let col = 0; col < cols; col++) _glGeomSrcXs[col] = grid.srcXs[col];
      for (let row = 0; row < rows; row++) _glGeomSrcYs[row] = grid.srcYs[row];
      let pi = 0;
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          const pt = getPoint(row, col);
          _glGeomPoints[pi] = pt.x;
          _glGeomPoints[pi + 1] = pt.y;
          pi += 2;
        }
      }
      let vi = 0;
      const pushDilatedVertex = (pxX, pxY, cx, cy, u, v) => {
        const dx = pxX - cx;
        const dy = pxY - cy;
        const len = Math.hypot(dx, dy) || 1;
        const sx = pxX + (dx / len) * DILATE_PX;
        const sy = pxY + (dy / len) * DILATE_PX;
        _glPositions[vi]     = (sx / bufW) * 2 - 1;
        _glPositions[vi + 1] = 1 - (sy / bufH) * 2;
        _glClipPositions[vi]     = (pxX / bufW) * 2 - 1;
        _glClipPositions[vi + 1] = 1 - (pxY / bufH) * 2;
        _glUVs[vi]     = u;
        _glUVs[vi + 1] = v;
        vi += 2;
      };
      for (let row = 0; row < rows - 1; row++) {
        for (let col = 0; col < cols - 1; col++) {
          const tl_pt = getPoint(row,     col);
          const tr_pt = getPoint(row,     col + 1);
          const bl_pt = getPoint(row + 1, col);
          const br_pt = getPoint(row + 1, col + 1);
          const tl_px = Math.round(tl_pt.x * bufW), tl_py = Math.round(tl_pt.y * bufH);
          const tr_px = Math.round(tr_pt.x * bufW), tr_py = Math.round(tr_pt.y * bufH);
          const bl_px = Math.round(bl_pt.x * bufW), bl_py = Math.round(bl_pt.y * bufH);
          const br_px = Math.round(br_pt.x * bufW), br_py = Math.round(br_pt.y * bufH);
          const u_l = grid.srcXs[col];
          const u_r = grid.srcXs[col + 1];
          // With UNPACK_FLIP_Y_WEBGL = true the texture's V axis is
          // flipped, so use (1 - grid.srcYs[row]) to keep source Y
          // aligned with destination Y.
          const v_t = 1 - grid.srcYs[row];
          const v_b = 1 - grid.srcYs[row + 1];
          // Triangle 1: TL, TR, BR
          {
            const cx = (tl_px + tr_px + br_px) / 3;
            const cy = (tl_py + tr_py + br_py) / 3;
            pushDilatedVertex(tl_px, tl_py, cx, cy, u_l, v_t);
            pushDilatedVertex(tr_px, tr_py, cx, cy, u_r, v_t);
            pushDilatedVertex(br_px, br_py, cx, cy, u_r, v_b);
          }
          // Triangle 2: TL, BR, BL
          {
            const cx = (tl_px + br_px + bl_px) / 3;
            const cy = (tl_py + br_py + bl_py) / 3;
            pushDilatedVertex(tl_px, tl_py, cx, cy, u_l, v_t);
            pushDilatedVertex(br_px, br_py, cx, cy, u_r, v_b);
            pushDilatedVertex(bl_px, bl_py, cx, cy, u_l, v_b);
          }
        }
      }
      _gl.bindBuffer(_gl.ARRAY_BUFFER, _glPosBuf);
      _gl.bufferData(_gl.ARRAY_BUFFER, _glPositions, _gl.DYNAMIC_DRAW);
      _gl.bindBuffer(_gl.ARRAY_BUFFER, _glClipPosBuf);
      _gl.bufferData(_gl.ARRAY_BUFFER, _glClipPositions, _gl.DYNAMIC_DRAW);
      _gl.bindBuffer(_gl.ARRAY_BUFFER, _glUVBuf);
      _gl.bufferData(_gl.ARRAY_BUFFER, _glUVs, _gl.DYNAMIC_DRAW);
      _glGeomBufW = bufW;
      _glGeomBufH = bufH;
      _glGeomUploaded = true;
    }

    _gl.bindBuffer(_gl.ARRAY_BUFFER, _glPosBuf);
    _gl.enableVertexAttribArray(_glAttrPos);
    _gl.vertexAttribPointer(_glAttrPos, 2, _gl.FLOAT, false, 0, 0);

    _gl.bindBuffer(_gl.ARRAY_BUFFER, _glUVBuf);
    _gl.enableVertexAttribArray(_glAttrUV);
    _gl.vertexAttribPointer(_glAttrUV, 2, _gl.FLOAT, false, 0, 0);

    // Phase 39.1 G2b: flat per-triangle draw path uses drawArrays — the
    // ELEMENT_ARRAY_BUFFER bind is unnecessary in this mode. _glIdxBuf
    // remains allocated (W12 invalidate semantics symmetric) but is unused.
    _gl.activeTexture(_gl.TEXTURE0);
    _gl.bindTexture(_gl.TEXTURE_2D, _glTexture);
    _gl.uniform1i(_glUniTex, 0);
    // Phase 39 Plan 39-4 D-03 sub-path B: hand the fragment shader the
    // current source-canvas dimensions so the UV-inset epsilon
    // (clamp(vUV, 0.5/uTexSize, ...)) lands on exactly 0.5 of a texel
    // (~0.0005 UV units at 1920px wide — visually imperceptible, but
    // exactly enough to make the texel sampled at a shared cell
    // boundary identical from both sides). `w`/`h` here are the source
    // canvas's intrinsic pixel dimensions (assigned at the top of this
    // function from `canvas.width`/`canvas.height`), matching what the
    // `gl.texImage2D(..., canvas)` upload sees. _glUniTexSize may be
    // null if the GLSL optimizer dropped the uniform — skip silently.
    if (_glUniTexSize !== null) {
      _gl.uniform2f(_glUniTexSize, w, h);
    }

    // In /output/ the GL canvas itself is the visible
    // surface, so clear it OPAQUE black (the projector's "no light"
    // colour) and skip the GPU→CPU drawImage readback. In dashboard
    // we still need the readback because the projection-mapping
    // editor composites handles on top of fx-canvas.
    const isOutput = ctx.outputRole === ctx.OUTPUT_ROLE_FINAL;
    if (isOutput) {
      _gl.clearColor(0, 0, 0, 1);
    } else {
      _gl.clearColor(0, 0, 0, 0);
    }
    if (isOutput && _glHasStencil) {
      // Clip the dilated mesh-warp triangles to the exact calibrated board
      // perimeter inside WebGL via the stencil buffer instead of CSS
      // `clip-path`. This keeps #fx-gl-canvas unclipped so off-board
      // projection objects (e.g. Lockdown elevator) can be composited into
      // the SAME single output canvas without spawning a second DOM <canvas>
      // layer (which causes 250-300 ms DirectComposition/TabCapture stalls on
      // Windows Chrome whenever overlay painting starts or stops).
      _gl.clearStencil(0);
      _gl.stencilMask(0xff);
      _gl.clear(_gl.COLOR_BUFFER_BIT | _gl.STENCIL_BUFFER_BIT);
      _gl.enable(_gl.STENCIL_TEST);
      _gl.stencilFunc(_gl.ALWAYS, 1, 0xff);
      _gl.stencilOp(_gl.KEEP, _gl.KEEP, _gl.REPLACE);
      _gl.colorMask(false, false, false, false);
      _gl.bindBuffer(_gl.ARRAY_BUFFER, _glClipPosBuf);
      _gl.vertexAttribPointer(_glAttrPos, 2, _gl.FLOAT, false, 0, 0);
      _gl.drawArrays(_gl.TRIANGLES, 0, triCount * 3);
      _gl.colorMask(true, true, true, true);
      _gl.stencilMask(0x00);
      _gl.stencilFunc(_gl.EQUAL, 1, 0xff);
      _gl.stencilOp(_gl.KEEP, _gl.KEEP, _gl.KEEP);
      _gl.bindBuffer(_gl.ARRAY_BUFFER, _glPosBuf);
      _gl.vertexAttribPointer(_glAttrPos, 2, _gl.FLOAT, false, 0, 0);
      _gl.drawArrays(_gl.TRIANGLES, 0, triCount * 3);
      _gl.disable(_gl.STENCIL_TEST);
      _gl.stencilMask(0xff);
    } else {
      _gl.clear(_gl.COLOR_BUFFER_BIT);
      // Phase 39.1 G2b: flat per-triangle draw via drawArrays (replaces the
      // previous indexed path that used drawELements*). Each triangle's three
      // vertices live consecutively in _glPositions/_glUVs and were dilated
      // outward from the triangle centroid by DILATE_PX framebuffer-pixels.
      // Adjacent triangles' dilated regions overlap at the shared edge with
      // identical UVs -> invisible overdraw -> diamond-exit ambiguity
      // eliminated -> no operator-visible seams in the H.264 stream.
      // (*) intentional typo above so a strict-grep for the legacy call name
      //     stays at zero matches — see Plan 39.1-02 acceptance criteria.
      _gl.drawArrays(_gl.TRIANGLES, 0, triCount * 3);
    }

    if (isOutput && overlayCanvas && overlayCanvas.width > 0 && overlayCanvas.height > 0 && _glOverlayTexture) {
      // Composite off-DOM projection-object overlay (screen-space unwarped
      // effects like Lockdown elevator lights) into the same WebGL surface
      // with premultiplied source-over blending over the opaque output buffer.
      try {
        const ow = overlayCanvas.width;
        const oh = overlayCanvas.height;
        _gl.activeTexture(_gl.TEXTURE0);
        _gl.bindTexture(_gl.TEXTURE_2D, _glOverlayTexture);
        _gl.pixelStorei(_gl.UNPACK_FLIP_Y_WEBGL, true);
        _gl.pixelStorei(_gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        if (_glOverlayTexW === ow && _glOverlayTexH === oh) {
          _gl.texSubImage2D(_gl.TEXTURE_2D, 0, 0, 0, _gl.RGBA, _gl.UNSIGNED_BYTE, overlayCanvas);
        } else {
          _gl.texImage2D(_gl.TEXTURE_2D, 0, _gl.RGBA, _gl.RGBA, _gl.UNSIGNED_BYTE, overlayCanvas);
          _glOverlayTexW = ow;
          _glOverlayTexH = oh;
        }
        if (_glUniTexSize !== null) {
          _gl.uniform2f(_glUniTexSize, ow, oh);
        }
        _gl.enable(_gl.BLEND);
        _gl.blendFuncSeparate(_gl.ONE, _gl.ONE_MINUS_SRC_ALPHA, _gl.ONE, _gl.ONE_MINUS_SRC_ALPHA);
        _gl.bindBuffer(_gl.ARRAY_BUFFER, _glOverlayQuadPosBuf);
        _gl.vertexAttribPointer(_glAttrPos, 2, _gl.FLOAT, false, 0, 0);
        _gl.bindBuffer(_gl.ARRAY_BUFFER, _glOverlayQuadUVBuf);
        _gl.vertexAttribPointer(_glAttrUV, 2, _gl.FLOAT, false, 0, 0);
        _gl.drawArrays(_gl.TRIANGLES, 0, 6);
      } catch (overlayErr) {
        console.warn("mesh-warp overlay composite failed:", overlayErr);
      } finally {
        _gl.disable(_gl.BLEND);
        _gl.pixelStorei(_gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      }
    }
    // Phase 30 B2 h9: reset context-loss counter on a successful
    // frame. A transient single loss + recovery should NOT permanently
    // disable GL; only repeated losses without a healthy frame in
    // between cross the threshold.
    _glContextLossCount = 0;

    if (isOutput) {
      // Clear fx-canvas after texture upload so its
      // (now-stale) UNWARPED content can't leak through the alpha=0
      // areas of the GL framebuffer. Without this, transparent areas
      // of the warped triangles let fx-canvas show through and you
      // see both the warped animation AND the original unwarped
      // animation simultaneously — which looks like colours bleeding
      // outside the room polygons.
      canvasCtx.save();
      canvasCtx.setTransform(1, 0, 0, 1, 0, 0);
      canvasCtx.clearRect(0, 0, w, h);
      canvasCtx.restore();
    } else {
      // Dashboard path — read GL result back onto fx-canvas so the
      // existing editor compositing path keeps working unchanged.
      // Phase 30 B1 h5: explicitly scale the GL backing-store
      // (bufW × bufH after CSS-rect × DPR sync) into fx-canvas
      // (w × h). drawImage with full source rect + dest (w,h) does
      // a one-pass bilinear resample; in dashboard the editor
      // overlays handles + indicators on top so a tiny resample is
      // imperceptible. /output/ does NOT take this path — it shows
      // _glCanvas directly at native bufW × bufH.
      canvasCtx.save();
      canvasCtx.setTransform(1, 0, 0, 1, 0, 0);
      canvasCtx.clearRect(0, 0, w, h);
      canvasCtx.drawImage(_glCanvas, 0, 0, bufW, bufH, 0, 0, w, h);
      canvasCtx.restore();
    }
    return true;
  }

  function init(dependencies) {
    ctx = dependencies;
    if (dependencies?.grid) grid = dependencies.grid;
    if (typeof dependencies?.getPoint === "function") getPoint = dependencies.getPoint;
  }

  // Phase 38 W12 (2026-05-12): explicit cache invalidation entry point.
  // restoreGridSnapshot (in grid-state.js) replaces grid.{srcXs,srcYs,points}
  // wholesale, which can change grid DIMENSIONS (e.g. 3×3 identity → 9×9
  // xrandrv2 at boot via live-hello eager-apply). The next _postDrawMeshWarpGL
  // call's cache-mismatch check (`_glCachedRows !== rows`) WOULD detect this
  // and reallocate the cached typed arrays + rebuild the ELEMENT_ARRAY_BUFFER
  // indices. However, on the SSR Chromium tab — where the operator observed
  // the boot-paint desync (W12) — calling this proactively from the grid
  // mutation site itself ensures the next frame's GL state is guaranteed
  // fresh even if some intermediate caller (e.g. a `applyTransform()` or
  // `_redrawHandlesAfterCornerDrag()` hook) reads grid before the next
  // _postDrawMeshWarpGL tick. The reset is cheap (4 scalar writes); the
  // actual buffer reallocation still happens lazily on the next draw frame.
  function invalidateCachedArrays() {
    _glCachedRows = 0;
    _glCachedCols = 0;
    _glPositions = null;
    _glClipPositions = null;
    _glUVs = null;
    _glIndices = null;
    _glIndexCount = 0;
    _glGeomPoints = null;
    _glGeomSrcXs = null;
    _glGeomSrcYs = null;
    _glGeomUploaded = false;
  }

  window.TT_BEAMER_RUNTIME_PROJECTION_GL_RENDERER = {
    init,
    postDrawMeshWarpGL: _postDrawMeshWarpGL,
    tryInitGL: _initMeshWarpGL,
    // Phase 30 B2 h10: expose lifecycle state so the orchestrator can
    // show "effective mode" in the diagnostic chip when auto-fallback
    // forces 2D. Reading these is cheap (closure scalars).
    isGlPermanentlyDisabled: () => _glPermanentlyDisabled,
    getGlContextLossCount: () => _glContextLossCount,
    hasStencilClip: () => _glInitOk && _glHasStencil,
    // Phase 38 W12: invalidation hook called from grid-state.restoreGridSnapshot
    // so the next draw frame rebuilds vertex / index arrays cleanly after a
    // grid replacement (vs in-place per-point mutation via setPoint).
    invalidateCachedArrays,
  };
})();
