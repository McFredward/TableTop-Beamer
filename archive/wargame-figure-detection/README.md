# Archived Wargame / RPG Automatic Figure Detection & Masking (v2.3.0)

This directory stores verbatim snapshots of the Wargame / RPG automatic miniature detection and silhouette blackout mask implementation that was shelved in **v2.3.0** due to instability on small miniatures.

- Full architecture notes and restoration steps: [`docs/archive/wargame-figure-detection-and-mask.md`](../../docs/archive/wargame-figure-detection-and-mask.md)
- **Unaffected systems:**
  - Nemesis & Nemesis: Lockdown camera automation, vision detection, Trigger Pad, and AI Intruder Player remain completely active and untouched.
  - Wargame / RPG Manual Cutout (`Cutout` brush/rectangle tool) remains active and untouched.

## Snapshot Inventory

- `figure-detection-controls.snapshot.js` — Client UI toggles (`#platform-live-track`, `#platform-bm-mask-figures-toggle`, `#platform-base-detection-card`), `runAnonymousBaseScan`, `stabilizeAnonymousBases`, and `toggleBaseDetection` from `src/app/runtime/ui/platform-controls.js`.
- `projector-blackout-mask.snapshot.js` — `drawDetectedBasesAndBlackout` from `src/app/runtime/render/runtime-platform-overlay.js`.
- `server-detect-bases.snapshot.mjs` — `detectBaseObjects` orchestration from `server.mjs`.
- `base-seg-vision.snapshot.mjs` — Snapshot of `src/server/base-seg-vision.mjs`.
- `base_seg_worker.snapshot.py` — Snapshot of `scripts/base_seg_worker.py`.
