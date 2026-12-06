// Runtime-env constants. Output role detection - CONTROL vs FINAL -
// plus the OUTPUT_ROLE_FINAL string constant used by orchestration
// to gate output-only behaviour.

(() => {
  const OUTPUT_ROLE_CONTROL = "control";
  const OUTPUT_ROLE_FINAL = "final-output";

  function resolveOutputRoleFromLocation(locationLike = window.location) {
    const pathname = locationLike?.pathname || "/";
    if (pathname === "/output/final" || pathname.startsWith("/output/final/")) {
      return OUTPUT_ROLE_FINAL;
    }
    if (pathname === "/output" || pathname.startsWith("/output/")) {
      return OUTPUT_ROLE_FINAL;
    }
    // Phase 34 D-04 fix (post-UAT): SSR Chromium tab navigates to /ssr
    // and renders the FINAL polygon-mapped projection — same content the
    // pre-Phase-34 /output?ssr=1 tab rendered. Without this branch the
    // SSR tab falls into OUTPUT_ROLE_CONTROL (dashboard mode) and the
    // captured H264 stream shows the operator UI instead of the
    // projection, plus runs the full dashboard orchestration which
    // pegs the SSR-tab CPU. getRuntimeEnvironment() already classifies
    // /ssr as "server-ssr"; this brings outputRole into alignment.
    if (pathname === "/ssr" || pathname.startsWith("/ssr/")) {
      return OUTPUT_ROLE_FINAL;
    }
    return OUTPUT_ROLE_CONTROL;
  }

  function resolveLiveWebSocketUrl({ outputRole, projectionRenderer = false, locationLike = window.location } = {}) {
    const resolvedRole = outputRole || resolveOutputRoleFromLocation(locationLike);
    const protocol = locationLike?.protocol === "https:" ? "wss:" : "ws:";
    const host = locationLike?.host || window.location.host;
    return `${protocol}//${host}/api/live/ws?role=${encodeURIComponent(resolvedRole)}${projectionRenderer ? "&projectionRenderer=1" : ""}`;
  }

  /**
   * Phase 31 Plan 05 — runtime-environment classification used by Phase-30
   * hotfix gates. See `.planning/phases/phase-31/31-HOTFIX-AUDIT.md` for
   * the full classification of which hotfixes are Pi-only vs server-keep.
   *
   * Three classifications:
   *   - "server-ssr"  — the SSR Chromium tab on the server (URL has ?ssr=1)
   *   - "pi"          — Pi /output/ in receiver mode, OR ARM hardware
   *                     defense-in-depth fallback even with ?ssr=1
   *   - "desktop"     — dashboard / control role on operator workstation
   *
   * ARM-UA defense-in-depth: a Pi 4 (`armv7l|armv8|aarch64`) cannot
   * legitimately produce ?ssr=1 because the SSR tab is server-spawned on
   * x86_64 hardware (RESEARCH.md § Q1). If we ever see ARM UA we clamp
   * to "pi" regardless of URL — the worst case is a defensive Pi-class
   * code path running on an ARM machine that doesn't need it (no quality
   * regression beyond Phase-30 baseline).
   *
   * @param {object} [opts]
   * @param {{pathname:string,search:string}} [opts.location]
   * @param {string} [opts.userAgent]
   * @returns {"pi"|"server-ssr"|"desktop"}
   */
  function getRuntimeEnvironment({ location: loc, userAgent: ua } = {}) {
    const safeLoc = loc ?? (typeof window !== "undefined" ? window.location : { pathname: "/", search: "" });
    const safeUa = typeof ua === "string"
      ? ua
      : (typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
        ? navigator.userAgent
        : "");
    if (safeUa && /armv7l|armv8|aarch64/i.test(safeUa)) {
      return "pi";
    }
    const search = safeLoc?.search ?? "";
    const pathname = safeLoc?.pathname ?? "/";
    // Phase 34 D-04: SSR tab is now identified by pathname /ssr (or
    // /ssr/<sub>) AT SERVER ROUTE LEVEL. The legacy ?ssr=1 query
    // discriminator is kept as a quiet tolerance — no consumer remains
    // that legitimately uses it (ssr-render-host.mjs:450 + 824 are
    // updated in 34-B Task 3 to navigate /ssr directly), but classifying
    // a stale ?ssr=1 URL as "server-ssr" rather than "pi" is the safe
    // direction (no quality regression beyond Phase-30 baseline).
    const isSsrPath = pathname === "/ssr" || pathname.startsWith("/ssr/");
    const isSsrQuery = /[?&]ssr=1(\b|&)/.test(search);
    const isSsr = isSsrPath || isSsrQuery;
    const isOutput =
      pathname === "/output" ||
      pathname === "/output/" ||
      pathname.startsWith("/output/");
    if (isSsr) return "server-ssr";
    if (isOutput) return "pi";
    return "desktop";
  }

  window.TT_BEAMER_RUNTIME_ENV = {
    OUTPUT_ROLE_CONTROL,
    OUTPUT_ROLE_FINAL,
    resolveOutputRoleFromLocation,
    resolveLiveWebSocketUrl,
    getRuntimeEnvironment,
  };
})();
