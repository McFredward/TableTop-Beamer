// Track positions are measured in each board's printed artwork. X positions
// use a 1600-pixel-wide reference and Y is normalized to the artwork height.
const trackLayout = new Map([
  ["nemesis-board-a", {
    y: 0.9514,
    round: [895, 934, 973, 1012, 1051, 1090, 1129, 1192, 1231, 1269, 1308, 1347, 1385, 1424, 1462, 1523],
    destruction: [96, 137, 174, 236, 274, 313, 369],
  }],
  ["nemesis-board-b", {
    y: 0.9632,
    round: [895, 934, 972, 1011, 1050, 1089, 1128, 1190, 1229, 1268, 1307, 1346, 1385, 1423, 1462, 1520],
    destruction: [99, 138, 177, 237, 275, 314, 370],
  }],
]);

export function isClassicNemesisBoard(id) {
  return trackLayout.has(id);
}

const rules = {
  noise: { label: "Light Flicker", asset: "hull-flicker" },
  fire: { label: "Fire", asset: "/resources/animations/fire.gif" },
  malfunction: { label: "Malfunction", asset: "/resources/animations/malfunction.gif" },
  alien: { label: "Alarm", asset: "intruder-alert" },
  round: { label: "Scanning", asset: "special-scanning" },
  "self-destruct": { label: "Intruder Alert", asset: "intruder-alert" },
};

export function trackActivation(kind, value) {
  if (kind === "round" && Number.isInteger(value) && value >= 0 && value <= 15) return value >= 1 && value <= 8;
  if (kind === "self-destruct" && (value === null || Number.isInteger(value) && value >= 0 && value <= 6)) {
    return value !== null && value <= 3;
  }
}

function animationFor(board, kind) {
  const bank = kind === "self-destruct" ? board.insideFx : board.roomFx;
  const rule = rules[kind];
  const animations = bank?.animations?.filter(animation => !animation.cameraEvent);
  return animations?.find(animation => animation.assetRef === rule.asset)
    ?? animations?.find(animation => animation.name === rule.label);
}

export function trackAnimationBindings(board) {
  if (!isClassicNemesisBoard(board.boardId)) return [];
  return ["round", "self-destruct"].flatMap(track => {
    const definition = animationFor(board, track);
    const scope = track === "round" ? "room" : "inside";
    const roomId = scope === "room" ? board.roomCatalog.find(room => room.id === "special-cryoschlaf")?.id : null;
    if (!definition || definition.cameraTrigger || roomId === undefined) return [];
    return [{ track, scope, roomId, definition }];
  });
}

function rectContains([x, y, w, h], point) {
  return point.x >= x && point.x <= x + w && point.y >= y && point.y <= y + h;
}

function rectCovers(rect, [x, y, w, h]) {
  return rectContains(rect, { x, y }) && rectContains(rect, { x: x + w, y: y + h });
}

function zoneProbeBox(polygon) {
  if (!Array.isArray(polygon) || !polygon.length) return [0.25, 0.25, 0.5, 0.5];
  const xs = polygon.map(point => point.x);
  const ys = polygon.map(point => point.y);
  const minX = Math.max(0, Math.min(...xs));
  const maxX = Math.min(1, Math.max(...xs));
  const minY = Math.max(0, Math.min(...ys));
  const maxY = Math.min(1, Math.max(...ys));
  const cx = polygon.reduce((sum, point) => sum + point.x, 0) / polygon.length;
  const cy = polygon.reduce((sum, point) => sum + point.y, 0) / polygon.length;
  const width = Math.max(0.01, (maxX - minX) * 0.5);
  const height = Math.max(0.01, (maxY - minY) * 0.5);
  const left = Math.max(0, Math.min(1 - width, cx - width / 2));
  const top = Math.max(0, Math.min(1 - height, cy - height / 2));
  return [left, top, width, height];
}

function boxCenter([x, y, w, h]) {
  return { x: x + w / 2, y: y + h / 2 };
}

function polygonContains(polygon, point) {
  let inside = false;
  for (const [i, a] of polygon.entries()) {
    const b = polygon[(i + 1) % polygon.length];
    if ((a.y > point.y) !== (b.y > point.y) &&
        point.x < a.x + (point.y - a.y) * (b.x - a.x) / (b.y - a.y)) inside = !inside;
  }
  return inside;
}

function overlap([x, y, w, h], [a, b, c, d]) {
  const width = Math.min(x + w, a + c) - Math.max(x, a);
  const height = Math.min(y + h, b + d) - Math.max(y, b);
  return width > 0 && height > 0 ? width * height / (w * h) : 0;
}

function samePosition(a, b) {
  return overlap(a, b) >= 0.6 && overlap(b, a) >= 0.6;
}

const miniatureKinds = new Set(["alien", "character", "larva"]);
const occluders = new Set([...miniatureKinds, "hand", "dice", "damage-cube"]);
const uncertainThreshold = 0.25;
const MAX_CONFIRMATION_GAP_MS = 8000;
const COUNTER_READING_GAP_MS = 2500;
const SEEDED_CLEAR_CONFIRMATION = { frames: 3, duration: 1500 };

function recordFireSighting(state, boxes, figures, frameNumber) {
  // A projected flash can weaken a reading for one frame. For a gap,
  // require three strong sightings of the same marker within five frames.
  const recent = (state.fireSightings ?? []).filter(sighting => frameNumber - sighting.frameNumber <= 4);
  const confirmed = boxes.some(box => {
    const matching = recent.filter(sighting => sighting.boxes.some(previous => samePosition(box, previous)));
    return matching.length >= 2 || matching.at(-1)?.frameNumber === frameNumber - 1;
  });
  state.fireSightings = [...recent, { frameNumber, boxes, figures }];
  return confirmed;
}

function coversPosition(state, box, item) {
  if (reclassifies(state, box, item)) return false;
  const area = overlap(box, item.box);
  if (area <= 0.25) return false;
  const sightings = state.kind === "fire" ? state.fireSightings : state.markerSightings;
  if (!sightings || !miniatureKinds.has(item.kind)) return true;
  // Nearby figures can have boxes that extend into the marker even when
  // it is visible. Check for movement beyond the usual box jitter.
  return !sightings.some(sighting =>
    sighting.boxes.some(previous => samePosition(box, previous)) &&
    sighting.figures.some(previous => state.kind === "fire"
      ? samePosition(item.box, previous) && overlap(box, previous) + 0.15 >= area
      : previous.kind === item.kind && previous.anchor.every((position, axis) =>
        Math.abs(position - item.anchor[axis]) <= 0.28 * Math.min(previous.box[axis + 2], item.box[axis + 2]))));
}

function isPlayerAt(box, item, minConfidence = 0.80) {
  return item.kind === "character" && item.confidence >= minConfidence && samePosition(box, item.box);
}

function reclassifies(state, box, item) {
  return item.reclassifiedFrom?.kind === state.kind && samePosition(box, item.reclassifiedFrom.box);
}

function smallAlienRoom(zones, [x, y, width, height]) {
  const footprint = [0.3, 0.5, 0.7].map(fraction => ({ x: x + fraction * width, y: y + 0.7 * height }));
  const rooms = zones.filter(zone => !zone.corridor &&
    footprint.every(point => polygonContains(zone.polygon, point)));
  if (rooms.length !== 1) return null;
  const room = rooms[0];
  const xs = room.polygon.map(point => point.x);
  const ys = room.polygon.map(point => point.y);
  // A loose box can extend past the base of a short miniature. Require
  // a small footprint well within a single room before using it.
  return width * 2 <= Math.max(...xs) - Math.min(...xs) &&
    height * 2 <= Math.max(...ys) - Math.min(...ys) ? room : null;
}

function pieceZone(zones, item, allZones) {
  const point = { x: item.anchor[0], y: item.anchor[1] };
  const containing = zones.filter(zone => (allZones || item.kind === "noise" || !zone.corridor) &&
    polygonContains(zone.polygon, point));
  const corridors = containing.filter(zone => zone.corridor);
  const candidates = corridors.length ? corridors : containing;
  if (candidates.length === 1) return candidates[0];
  if (item.kind === "alien" && !candidates.length && !zones.some(zone => zone.corridor && polygonContains(zone.polygon, point))) {
    return smallAlienRoom(zones, item.box);
  }
  return null;
}

export function makeGameLayout(definition, cameraBoard, width, height) {
  const at = ([x, y]) => {
    const point = cameraBoard.at({ x, y });
    return { x: point.x / width, y: point.y / height };
  };
  const zones = definition.roomCatalog.filter(({ name, polygon, meta }) =>
    !meta?.projectionObject && /^(?:\d{3}(?:-\d{3}(?:-\d+)?)?|TC(?:-\d+)?)$/.test(name) && polygon?.length >= 3)
    .map(({ id, name, polygon }) => ({ id, name, corridor: !/^\d{3}$/.test(name), polygon: polygon.map(at) }));
  const effects = Object.fromEntries(Object.keys(rules).map(kind => {
    const effect = animationFor(definition, kind);
    return [kind, effect && { id: effect.id, name: effect.name }];
  }));
  const tracks = trackLayout.get(definition.boardId);
  const roundSlots = tracks?.round.map((x, i) => ({ x, value: 15 - i, track: "round" })) ?? [];
  const destructionSlots = tracks?.destruction.map((x, i) => ({ x, value: 6 - i, track: "self-destruct" })) ?? [];
  const slots = [...roundSlots, ...destructionSlots].map(slot => {
    const x = slot.x / 1600, y = tracks.y;
    return { ...slot, y, enabled: trackActivation(slot.track, slot.value), polygon: [[x - 0.0116, y - 0.017], [x + 0.0116, y - 0.017],
      [x + 0.0116, y + 0.017], [x - 0.0116, y + 0.017]].map(at) };
  });
  return { zones, effects, slots, cryo: zones.find(zone => zone.id === "special-cryoschlaf") };
}

function slotBounds(polygon) {
  const xs = polygon.map(point => point.x);
  const ys = polygon.map(point => point.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return [left, top, Math.max(...xs) - left, Math.max(...ys) - top];
}

function slotOverlappedByOccluder(bounds, box) {
  if (!Array.isArray(box) || box.length < 4) return false;
  return overlap(bounds, box) >= 0.10 || rectContains(box, boxCenter(bounds));
}

function modelTrackMarkerMatchesSlot(slot, bounds, markers, minConfidence = 0.32) {
  if (!Array.isArray(markers) || !markers.length) return false;
  const center = boxCenter(bounds);
  const [sx, sy, sw, sh] = bounds;
  const expanded = [sx - sw * 0.35, sy - sh * 0.45, sw * 1.7, sh * 1.9];
  return markers.some(marker => {
    if (!marker || marker.confidence < minConfidence) return false;
    const mx = marker.anchor?.[0] ?? (Array.isArray(marker.box) ? marker.box[0] + marker.box[2] / 2 : NaN);
    const my = marker.anchor?.[1] ?? (Array.isArray(marker.box) ? marker.box[1] + marker.box[3] / 2 : NaN);
    if (!Number.isFinite(mx) || !Number.isFinite(my)) return false;
    if (polygonContains(slot.polygon, { x: mx, y: my })) return true;
    return Math.abs(mx - center.x) <= sw * 0.72 && Math.abs(my - center.y) <= sh * 1.1 &&
      Array.isArray(marker.box) && overlap(expanded, marker.box) > 0;
  });
}

function slotCoveredByModel(bounds, coverages) {
  return coverages.some(cov => Array.isArray(cov) && cov.length === 4 && rectCovers(cov, bounds));
}

function modelTrackMarkerOnOtherSlot(targetSlot, slots, markers, minConfidence = 0.32) {
  if (!Array.isArray(markers) || !markers.length) return false;
  return slots.some(other => other.value !== targetSlot.value &&
    modelTrackMarkerMatchesSlot(other, slotBounds(other.polygon), markers, minConfidence));
}

export function createGameObserver(layout, {
  kinds = ["noise", "fire", "malfunction", "alien"], minConfidence = 0.62, checkVisibility = false, allZones = false,
  startOnStrongReading = false, clearConfirmation, clearClassName, trackConfirmation,
} = {}) {
  const current = new Map();
  const tracks = new Map();
  const detectionThreshold = minConfidence;
  const strongConfidence = Math.max(0.90, minConfidence + 0.12);
  const trackFrames = Math.max(1, trackConfirmation?.frames ?? 2);
  const trackDuration = Math.max(0, trackConfirmation?.duration ?? 0);
  const trackActivationFrames = Math.max(trackFrames, trackConfirmation?.activationFrames ?? trackFrames);
  const trackActivationDuration = Math.max(trackDuration, trackConfirmation?.activationDuration ?? trackDuration);
  const trackMaxGapFrames = trackConfirmation?.maxGapFrames ?? Infinity;
  let lastId, lastTime, lastGeneration, lastSequence;
  let frameNumber = 0;
  const activity = new Set(kinds);
  const stateFor = (key, init) => {
    if (!current.has(key)) current.set(key, { ...init, pending: 0, clear: 0, active: false });
    return current.get(key);
  };
  function view() {
    return {
      effects: [...current.values()].filter(item => item.status !== "removed" || item.confirmed)
        .map(({ kind, zone, status, active, count }) => ({ kind, zone: zone.name, effect: layout.effects[kind],
          scope: kind === "self-destruct" ? "inside" : "room",
          roomId: zone.id, active, status, count })),
      tracks: [...tracks].map(([kind, { value, status }]) => ({ kind, value, status })),
    };
  }

  function observe(frame) {
    if (frame.frameId === lastId) return view();
    const [timestamp, generation, sequence] = frame.frameId.split("-").map(Number);
    if (lastId && generation === lastGeneration && sequence <= lastSequence) return view();
    if (lastId && (timestamp - lastTime > MAX_CONFIRMATION_GAP_MS || generation !== lastGeneration)) {
      for (const state of current.values()) {
        state.pending = state.clear = state.clearOpposite = 0;
        if (!state.active) state.fireSightings = [];
      }
      for (const track of tracks.values()) {
        track.pending = 0;
        track.gapFrames = 0;
        track.candidate = undefined;
        track.candidateSince = undefined;
        track.observedAt = undefined;
      }
    }
    lastId = frame.frameId;
    lastTime = timestamp;
    lastGeneration = generation;
    lastSequence = sequence;
    frameNumber++;

    const hits = new Map();
    const confirmedRemovals = [];
    const aliases = new Map();
    for (const kind of activity) {
      for (const alias of frame.effectAliases?.[kind] ?? []) {
        if (!activity.has(alias)) aliases.set(alias, kind);
      }
    }
    const objects = aliases.size ? frame.objects.map(item => aliases.has(item.kind)
      ? { ...item, kind: aliases.get(item.kind) } : item) : frame.objects;
    const possibleOccluders = objects.filter(item => item.confidence >= uncertainThreshold);
    const figures = possibleOccluders.filter(item => miniatureKinds.has(item.kind));
    const figureBoxes = figures.map(item => item.box);
    const fireBlockers = frame.objects.filter(item =>
      ((item.kind === "dice" && frame.classes.includes("dice"))
        || (item.kind === "damage-cube" && frame.classes.includes("damage-cube")))
      && item.confidence >= detectionThreshold);
    for (const item of objects) {
      if (!activity.has(item.kind) || !frame.classes.includes(item.kind) || item.confidence < detectionThreshold ||
          !layout.effects[item.kind]) continue;
      if (item.kind === "fire" && fireBlockers.some(blocker =>
        overlap(item.box, blocker.box) >= 2 / 3 && overlap(blocker.box, item.box) >= 2 / 3)) continue;
      if (item.kind === "alien" && possibleOccluders.some(other =>
        isPlayerAt(item.box, other, Math.max(0.80, item.confidence - 0.06)))) continue;
      const zone = pieceZone(layout.zones, item, allZones);
      if (!zone) continue;
      const key = item.kind + ":" + zone.id;
      const entry = hits.get(key) ?? { kind: item.kind, zone, boxes: [], verifiedAlienBoxes: [], strong: false };
      if (frame.effectAliases?.[item.kind] && entry.boxes.some(box => samePosition(box, item.box))) continue;
      entry.boxes.push(item.box);
      if (item.kind === "alien" && item.confidence >= strongConfidence) entry.verifiedAlienBoxes.push(item.box);
      if (startOnStrongReading && item.kind !== "malfunction" && !entry.strong &&
          item.confidence >= strongConfidence && !current.get(key)?.active &&
          !possibleOccluders.some(other => other.kind !== item.kind &&
            (occluders.has(other.kind) || other.kind === clearClassName) &&
            other.confidence >= detectionThreshold && samePosition(item.box, other.box)) &&
          (item.kind !== "fire" || item.markerVerified === true || frame.confirmFire?.(item.box)) &&
          ((item.kind !== "fire" && !checkVisibility) || !frame.fireOverexposed?.(item.box))) {
        entry.strong = true;
      }
      hits.set(key, entry);
    }

    for (const [key, hit] of hits) {
      const state = stateFor(key, { kind: hit.kind, zone: hit.zone });
      state.boxes = hit.boxes;
      state.seeded = false;
      if (hit.kind === "alien") {
        state.verifiedAlienBoxes = state.boxes.filter(box => hit.verifiedAlienBoxes.includes(box) ||
          state.verifiedAlienBoxes?.some(previous => samePosition(box, previous)));
      }
      state.count = hit.boxes.length;
      state.pending++;
      state.clear = 0;
      state.clearOpposite = 0;
      let confirmed = state.pending >= 2;
      if (state.kind === "fire") {
        confirmed = recordFireSighting(state, hit.boxes, figureBoxes, frameNumber);
      } else if (state.kind === "malfunction") {
        const earlier = (state.markerSightings ?? []).filter(sighting => frameNumber - sighting.frameNumber <= 3);
        // A brief pulse can look like a marker. Confirm a repeated location
        // before starting its effect, even when a single reading is strong.
        confirmed = earlier.some(sighting => hit.boxes.some(box =>
          sighting.boxes.some(previous => samePosition(box, previous))));
        state.markerSightings = [...earlier, { boxes: hit.boxes, figures, frameNumber }];
      }
      state.active ||= confirmed || hit.strong;
      state.status = state.active ? "visible" : "checking";
      state.confirmed ||= state.active;
    }
    for (const [key, state] of current) {
      if (hits.has(key) || !activity.has(state.kind) || state.status === "removed") continue;
      const missingCoverage = !frame.classes.includes(state.kind)
        || (state.seeded
          ? (state.zone.id !== null && !rectContains(frame.coverage, boxCenter(state.boxes[0])))
          : !state.boxes.every(box => rectCovers(frame.coverage, box)));
      const weakFireReading = state.kind === "fire" && possibleOccluders.some(item =>
        item.kind === "fire" && item.confidence < detectionThreshold &&
        state.boxes.some(box => samePosition(box, item.box)));
      const covered = state.boxes.some(box => {
        if (state.seeded) {
          return possibleOccluders.some(item => item.kind === "hand" && coversPosition(state, box, item));
        }
        const player = state.kind === "alien" &&
          !state.verifiedAlienBoxes?.some(previous => samePosition(box, previous)) &&
          possibleOccluders.some(item => isPlayerAt(box, item));
        return possibleOccluders.some(item =>
          (occluders.has(item.kind) || (item.kind === state.kind && state.kind !== "fire")) &&
          !(player && item.kind !== "hand" && samePosition(box, item.box)) && coversPosition(state, box, item));
      });
      const positionOverexposed = state.kind === "malfunction" ? frame.malfunctionOverexposed : frame.fireOverexposed;
      const overexposed = (checkVisibility || state.kind === "fire") && state.active && !missingCoverage &&
        state.boxes.some(box => positionOverexposed?.(box));
      if (!state.active && (!weakFireReading || missingCoverage || covered)) state.fireSightings = [];
      const blocked = missingCoverage || covered || overexposed;
      state.pending = 0;
      if (!state.clear) state.clearSince = timestamp;
      state.clear = blocked || weakFireReading ? 0 : state.clear + 1;
      const corrected = startOnStrongReading && !blocked && state.boxes.every(box => possibleOccluders.some(item =>
        item.confidence >= strongConfidence && reclassifies(state, box, item)));
      const oppositeSeen = Boolean(clearClassName && !blocked && frame.classes.includes(clearClassName) &&
        objects.some(item => item.kind === clearClassName && item.confidence >= detectionThreshold &&
          (pieceZone(layout.zones, item, allZones)?.id === state.zone.id ||
            (!state.seeded && state.boxes.some(box => samePosition(box, item.box))))));
      state.clearOpposite = oppositeSeen ? (state.clearOpposite ?? 0) + 1 : 0;
      const effectiveClear = state.seeded && (checkVisibility || state.kind === "fire")
        ? {
            frames: Math.max(clearConfirmation?.frames ?? 0, SEEDED_CLEAR_CONFIRMATION.frames),
            duration: Math.max(clearConfirmation?.duration ?? 0, SEEDED_CLEAR_CONFIRMATION.duration),
          }
        : clearConfirmation;
      const cleared = state.clearOpposite >= 2 || (effectiveClear
        ? state.clear >= effectiveClear.frames && timestamp - state.clearSince >= effectiveClear.duration
        : state.clear >= 2 || corrected);
      if (cleared) {
        if (state.active) confirmedRemovals.push({ zoneId: state.zone.id, boxes: state.boxes });
        state.active = false;
        state.seeded = false;
      }
      state.status = overexposed ? "overexposed" : blocked ? "occluded"
        : state.active || weakFireReading ? "checking" : "removed";
      if (!state.active) {
        state.count = 0;
        if (state.status === "removed") state.markerSightings = undefined;
      }
    }

    const hands = frame.objects.filter(item => item.kind === "hand" && item.confidence >= uncertainThreshold);
    const trackOccluders = [
      ...(Array.isArray(frame.trackOccluders) ? frame.trackOccluders.filter(item => item?.confidence >= 0.35) : []),
      ...frame.objects.filter(item => item.kind !== "track-marker" && item.kind !== "hand" && item.confidence >= 0.35),
    ];
    const modelTrackMarkers = Array.isArray(frame.modelTrackMarkers)
      ? frame.modelTrackMarkers.filter(item => item && item.confidence >= 0.32)
      : null;
    const modelTrackCoverages = Array.isArray(frame.modelTrackCoverage)
      ? (typeof frame.modelTrackCoverage[0] === "number" ? [frame.modelTrackCoverage] : frame.modelTrackCoverage)
      : [];
    for (const kind of ["round", "self-destruct"]) {
      const zone = kind === "round" ? layout.cryo : { id: null, name: "Ship interior" };
      const slots = layout.slots.filter(slot => slot.track === kind);
      if (!slots.length) continue;
      const handOverTrack = hands.length > 0 && slots.some(slot => {
        const bounds = slotBounds(slot.polygon);
        return hands.some(hand => overlap(bounds, hand.box) > 0);
      });
      const occluderOverSelfDestruct = kind === "self-destruct" && trackOccluders.length > 0 && slots.some(slot => {
        const bounds = slotBounds(slot.polygon);
        return trackOccluders.some(occ => slotOverlappedByOccluder(bounds, occ.box));
      });
      const matching = [];
      let slotVetoed = false;
      if (!handOverTrack) {
        for (const object of frame.objects) {
          if (object.kind !== "track-marker" || object.confidence < detectionThreshold || !frame.classes.includes(object.kind)) continue;
          const point = { x: object.anchor[0], y: object.anchor[1] };
          const slot = object.track === kind && Number.isInteger(object.value)
            ? slots.find(slot => slot.value === object.value)
            : slots.find(slot => polygonContains(slot.polygon, point));
          if (!slot) continue;
          const bounds = slotBounds(slot.polygon);
          const blockedByOccluder = trackOccluders.some(occ => slotOverlappedByOccluder(bounds, occ.box));
          const strongModelBead = modelTrackMarkers ? modelTrackMarkerMatchesSlot(slot, bounds, modelTrackMarkers, 0.50) : false;
          if (blockedByOccluder && !strongModelBead) {
            slotVetoed = true;
            continue;
          }
          matching.push({ slot, bounds });
        }
      }
      const existingReading = tracks.get(kind);
      if (matching.length === 1 && modelTrackMarkers !== null) {
        const { slot, bounds } = matching[0];
        const wouldBeCritical = slot.value === 0 ||
          (slot.enabled && !(existingReading?.initialized && trackActivation(kind, existingReading.value)));
        if (wouldBeCritical && slotCoveredByModel(bounds, modelTrackCoverages) &&
            !modelTrackMarkerMatchesSlot(slot, bounds, modelTrackMarkers, 0.32)) {
          // On dark-red/orange endpoint icons (value === 0: Skull / Hyperspace Jump), ONNX may
          // miss the transparent glass bead even when it is genuinely placed there. Veto value === 0
          // when ONNX detects the track's real bead still sitting on ANOTHER slot of this track
          // (e.g. encroaching Startspieler marker while bead is on round: 1), while keeping full
          // ONNX corroboration on numbered critical slots (self-destruct 1..3).
          const competingModelBead = modelTrackMarkerOnOtherSlot(slot, slots, modelTrackMarkers, 0.32);
          if (slot.value > 0 || competingModelBead) {
            matching.length = 0;
            slotVetoed = true;
          }
        }
      }
      // Endpoint rescue: when visual bead detection misses a glass bead on Skull / Hyperspace Jump
      // (value === 0) due to heavy glare or perspective shift, accept a high-confidence ONNX
      // track-marker cleanly inside slot 0 if unoccluded and no competing bead exists on the track.
      if (!handOverTrack && !slotVetoed && matching.length === 0 && modelTrackMarkers?.length) {
        const zeroSlot = slots.find(slot => slot.value === 0);
        if (zeroSlot) {
          const zeroBounds = slotBounds(zeroSlot.polygon);
          const blockedByOccluder = trackOccluders.some(occ => slotOverlappedByOccluder(zeroBounds, occ.box));
          if (!blockedByOccluder &&
              modelTrackMarkerMatchesSlot(zeroSlot, zeroBounds, modelTrackMarkers, 0.55) &&
              !modelTrackMarkerOnOtherSlot(zeroSlot, slots, modelTrackMarkers, 0.32)) {
            matching.push({ slot: zeroSlot, bounds: zeroBounds });
          }
        }
      }
      const empty = !handOverTrack && !occluderOverSelfDestruct && !slotVetoed &&
        kind === "self-destruct" && !matching.length && frame.emptyDestruction;
      if (!tracks.has(kind) && !matching.length && !empty) continue;
      const reading = existingReading ?? { value: null, pending: 0, gapFrames: 0, status: "checking", initialized: false };
      tracks.set(kind, reading);
      if (matching.length !== 1 && !empty) {
        reading.gapFrames = (reading.gapFrames ?? 0) + 1;
        if (!handOverTrack && !slotVetoed && matching.length === 0 && reading.gapFrames <= trackMaxGapFrames &&
            timestamp - reading.observedAt <= COUNTER_READING_GAP_MS) continue;
        reading.pending = 0;
        reading.gapFrames = 0;
        reading.candidate = undefined;
        reading.candidateSince = undefined;
        reading.status = "uncertain";
        if (current.has(kind)) current.get(kind).status = "uncertain";
        continue;
      }
      reading.gapFrames = 0;
      const matchedSlot = empty ? null : matching[0].slot;
      const value = empty ? null : matchedSlot.value;
      const candidate = empty ? "empty" : value;
      const continuing = candidate === reading.candidate && timestamp - reading.observedAt <= COUNTER_READING_GAP_MS;
      reading.pending = continuing ? reading.pending + 1 : 1;
      if (!continuing) reading.candidateSince = timestamp;
      reading.candidate = candidate;
      reading.observedAt = timestamp;
      reading.status = "checking";
      if (current.has(kind)) current.get(kind).status = "checking";
      const criticalTransition = !empty && (
        matchedSlot.value === 0 ||
        (matchedSlot.enabled && !(reading.initialized && trackActivation(kind, reading.value)))
      );
      const requiredFrames = criticalTransition ? trackActivationFrames : trackFrames;
      const requiredDuration = criticalTransition ? trackActivationDuration : trackDuration;
      const sustained = reading.pending >= requiredFrames &&
        timestamp - (reading.candidateSince ?? timestamp) >= requiredDuration;
      if (sustained || (reading.initialized && value === reading.value)) {
        reading.value = value;
        reading.initialized = true;
        reading.status = empty ? "inactive" : "confirmed";
        if (zone && layout.effects[kind]) {
          const state = stateFor(kind, { kind, zone });
          state.active = !empty && matchedSlot.enabled;
          state.status = "confirmed";
          state.confirmed = true;
        }
      }
    }
    const result = view();
    if (!clearConfirmation) return result;
    const positions = new Map();
    for (const { zone, boxes } of hits.values()) {
      for (const box of boxes) positions.set(box, zone.id);
    }
    return { ...result, confirmedRemovals, positions };
  }
  function seedActive(kind, zoneId = null) {
    if (!activity.has(kind) || !layout.effects[kind]) return false;
    const zone = layout.zones.find(candidate => candidate.id === zoneId);
    if (!zone) return false;
    const key = kind + ":" + zone.id;
    const existing = current.get(key);
    if (existing?.active) return true;
    const boxes = existing?.boxes?.length && !existing.seeded ? existing.boxes : [zoneProbeBox(zone.polygon)];
    current.set(key, {
      ...(existing ?? {}),
      kind,
      zone,
      boxes,
      seeded: !existing?.boxes?.length || existing.seeded === true,
      pending: 0,
      clear: 0,
      clearSince: undefined,
      clearOpposite: 0,
      active: true,
      confirmed: true,
      status: "checking",
      count: existing?.count || 1,
    });
    return true;
  }
  return { observe, snapshot: view, seedActive };
}
