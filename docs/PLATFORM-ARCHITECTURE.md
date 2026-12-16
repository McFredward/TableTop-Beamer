# TableTop Beamer — Generic Modular Platform Architecture

TableTop Beamer is designed as a **game-agnostic tabletop projection platform**. Rather than hardcoding rules for any single board game, wargame, or RPG, the core provides 7 composable, optional building blocks that any creator can combine via the UI, reusable Kit Packs, or lightweight Game Extensions.

All platform extensions are **100% backward-compatible**: legacy boards (`Nemesis`, `Nemesis: Lockdown`, `Frostpunk`, etc.) continue to work unchanged without requiring any migration.

---

## 1. The 7 Modular Platform Primitives

| # | Primitive | Domain / Runtime Modules | What You Can Build (Zero Code) |
|---|---|---|---|
| 1 | **Physical Scale & Surface** | `src/app/lib/domain/platform-board.js` | Real-world tabletop dimensions (`in` / `cm` / `mm`), blank mats, camera-snapshot table backgrounds (*Scan My Table*), square/hex/ruler grids, mat contrast presets (`dark`/`neutral`/`light`), projector coverage checks. |
| 2 | **Parametric Objects, States & Spontaneous Tools** | `src/app/lib/domain/platform-board.js`, `src/app/lib/domain/spontaneous-tools.js`, `src/app/lib/domain/projection-objects.js` | Aspect-corrected `circle`, `ring`, `cone`, `rect`, `line` templates; tap-to-cycle object states (e.g. Objective ownership); live drag-to-measure rulers with range bands and 2D LoS check; freehand tap-to-spawn stamps/auras/craters. |
| 3 | **Board Layers & Presets** | `src/app/lib/domain/platform-board.js` | Toggleable layer groups & one-tap presets (e.g. *Setup / Deployment* → *Active Play* → *Clean Table*), separate projector/dashboard visibility, `floor`/`surface`/`overlay` render planes, and role-scoped layers (e.g. GM-only *Fog of War*). |
| 4 | **3D Terrain Occlusion & Blind-Spot Geometry** | `src/app/lib/domain/occlusion-geometry.js`, `src/app/runtime/render/runtime-platform-overlay.js` | Exact 2.5D shadow projection from angled ceiling projectors + 2-point height pose calibration + Structured-Light 3D scan; clips `floor` animations/FX cleanly so nothing bleeds onto 3D building roofs/walls; Smart Label Clamping shifts labels out of shadows; computes `cameraBlindSpotMask` & partial-vs-full miniature occlusion; Shadow Advisor & 2D-footprint LoS. |
| 5 | **Declarative HUD & Board State** | `src/app/lib/domain/platform-hud.js`, `src/app/runtime/render/runtime-platform-hud.js`, `src/app/lib/domain/ship-ambience.js` | Freely positioned pure-black projected HUD panels built from reusable widgets (`counter`, `stepper`, `timer`, `card`, `status-grid`, `trigger-pad`), backed by synchronized `boardState`, state-change triggers, and state-escalated ambient soundscapes. |
| 6 | **Zero-Training Vision & Ghost Memory** | `src/app/lib/domain/vision-platform.js`, `scripts/aruco_board_vision.py`, `src/app/runtime/vision/animation-camera-bindings.js` | Standard ArUco/AprilTag bindings (`scale-corner`, `follow-object`, `spawn-stamp` with rotating range-dial presets, `trigger-action`), Gray-Code Structured-Light 3D terrain scanner, occlusion-aware **Ghost Memory** (never deletes/flickers tokens in camera blind spots), and **Dual-Camera Visibility Fusion**. |
| 7 | **Reusable Kits, Multi-Client Roles & Extension API** | `src/server/platform-service.mjs`, `src/server/platform-kits.mjs`, `src/server/platform-extensions.mjs`, `src/server/platform-routes.mjs` | Export/merge partial **Kit Packs** (`tt-beamer.kit-package.v1`) into any board; multi-client roles/colors (`Player A/B/C/D`, `GM`, `Observer`); shared AI/TTS service facade + sandboxed Extension API (auto-discovers `extensions/<id>/index.mjs`). |

---

## 2. How 3D Building Shadows & Camera Occlusion Work

### Projector Angle (Preventing Floor FX from Bleeding onto 3D Buildings)
For an angled ceiling projector at $P_{\text{proj}} = (X_p, Y_p, Z_p)$, any 3D roof/wall vertex $(x, y, h)$ casts a shadow onto the floor plane $z = 0$ at:

$$S(x, y, h) = \left(x + \frac{h}{Z_p - h}(x - X_p),\; y + \frac{h}{Z_p - h}(y - Y_p)\right)$$

Every floor ray hitting the non-convex 2D shadow volume $\text{Shadow}(F, h, P_{\text{proj}})$ physically intersects the building before reaching the table floor. TableTop Beamer supports **both**:
1. **Parametric 2.5D Masking (no camera needed):** Calibrate $P_{\text{proj}}$ via 2+ reference height clicks (`POST /api/platform/occlusion/calibrate-pose`) or manual rig height/offset, and attach `elevation.height` to terrain polygons.
2. **Structured-Light 3D Scan (with camera):** Project complementary Gray-Code stripe pairs (`generateGrayCodePatterns` / `decodeGrayCodeCaptures` / `computeStructuredLightTerrainMasks`). Every projector ray with camera parallax disparity above threshold is automatically masked into `projectorGrid`, regardless of ruin shape.

During rendering (`runtime-platform-overlay.js`), `floor`-plane content (animations, grids, deployment zones, auras, craters) is masked via `destination-out` on projector output, while `surface`-plane content renders intentionally on top of elevated roofs/vantage points, and labels automatically shift out of shadows (`findNearestLitPosition`).

### Camera Angle (Partial & Full Occlusion Behind 3D Ruins)
- `evaluateCameraVisibilityAtPoint(point, masks, { objectHeight })` distinguishes **unobstructed**, **partially visible** (e.g. tall walker peeking over a ruin wall), and **fully occluded** (floor token or infantry tucked behind a tall wall).
- `createOcclusionAwareTracker` implements **Ghost Memory**: markers vanishing inside or along the edge of `cameraBlindSpotMask` transition to `status: "occluded"` instead of flickering or being removed, while removals in clear open space clear normally.
- `fuseMultiCameraObservations` merges feeds from 2+ cameras weighted by each camera's unobstructed visibility at each table coordinate.

---

## 3. Reference Extensions (Examples Outside Core)

Two built-in reference extensions demonstrate how game-specific features plug into the platform without polluting the TT-Beamer core:

- **`roster-importer`** (`src/server/extensions/roster-importer.mjs`): Imports **OPR Army Forge**, **NewRecruit / BattleScribe**, or custom JSON unit rosters into `boardState.rosters[role]` with one-tap movement/weapon/aura/cone projection and Activated/Shaken/Wounds tracking.
- **`solo-ai-director`** (`src/server/extensions/solo-ai-director.mjs`): Offline deterministic tactical Solo/Co-op AI engine (with optional LLM/TTS via the shared AI/TTS core) that checks 2D LoS + camera blind spots, flags `requiresConfirmation` for Ghost-Memory targets instead of hallucinating through walls, and projects movement arrows + target rings directly onto the table.

Custom extensions can be placed under `extensions/<my-extension>/index.mjs` exporting `{ id, name, actions, handleAction(action, payload, ctx) }`.

---

## 4. HTTP & WebSocket API Summary

- **HTTP:** `/api/platform/catalog`, `/api/platform/state`, `/api/platform/config`, `/api/platform/layers`, `/api/platform/tools/{ruler,stamp,object-state,highlights,los}`, `/api/platform/occlusion/{calibrate-pose,compute,scan}`, `/api/platform/vision/markers{,/override}`, `/api/platform/boards/create`, `/api/platform/surface/snapshot`, `/api/platform/kits/{export,import}`, `/api/platform/extensions{,/:id/action}`.
- **WebSocket:** `live-hello` includes `platform`; server broadcasts `platform-state`; control clients may emit `platform-role` and `platform-ruler`.
