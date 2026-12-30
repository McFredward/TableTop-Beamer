// Dashboard panel for the Mr. Jack board: pick a character, tap its cell, and
// footprints mark the cells it can reach. Also aims Watson's lantern and toggles
// manholes, gaslights and police cordons, and runs the calls for witnesses.

import {
  CELLS,
  CHARACTERS,
  DIRECTIONS,
  EXITS,
  GASLIGHTS,
  getCharacter,
  getLanternCells,
  getWitnessReport,
  MANHOLES,
  MR_JACK_BOARD_ID,
  restoreState,
} from "../../lib/domain/mr-jack.js";

const TAP_SLOP_PX = 8;
const RING_MODE_LABELS = { call: "Anneaux à l'appel", always: "Anneaux toujours", never: "Anneaux jamais" };

const panel = document.getElementById("mr-jack-panel");
const controlPanel = document.getElementById("control-panel");
let state = null; // null while another board is active
let pointerDownAt = null;

const statusEl = document.createElement("p");
statusEl.className = "status-line";
statusEl.setAttribute("role", "status");

async function send(action, payload = {}) {
  try {
    const res = await fetch("/api/platform/extensions/mr-jack/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: MR_JACK_BOARD_ID, action, payload }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    applySnapshot(data.snapshot);
  } catch (err) {
    statusEl.textContent = `Erreur : ${err.message}`;
  }
}

// Selecting the selected character again deselects it, which hides its moves.
function toggleSelection(id) {
  send("select", { character: state.selected === id ? null : id });
}

function button(label, onClick, { pressed = null, color = null } = {}) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "rd-btn rd-btn-ghost";
  el.textContent = label;
  if (pressed !== null) el.setAttribute("aria-pressed", String(pressed));
  if (color) el.style.setProperty("--mr-jack-color", color);
  el.addEventListener("click", onClick);
  return el;
}

function statusLine(text) {
  const el = document.createElement("p");
  el.className = "status-line";
  el.textContent = text;
  return el;
}

function group(title, buttons) {
  const wrap = document.createElement("div");
  wrap.className = "mr-jack-group";
  wrap.setAttribute("role", "group");
  wrap.setAttribute("aria-label", title);
  wrap.append(...buttons);
  const heading = document.createElement("h3");
  heading.textContent = title;
  return [heading, wrap];
}

function describeStatus() {
  const selected = getCharacter(state.selected);
  const warning = [[state.coveredManholes, "égout(s) fermé(s)"], [state.cordons, "barrière(s) de police"]]
    .filter(([list]) => list.length !== 2)
    .map(([list, label]) => ` Attention : ${list.length} ${label}, 2 dans les règles.`)
    .join("");
  if (!selected) return `Choisis un personnage, ou touche sa case.${warning}`;
  return `${selected.name} en ${state.positions[selected.id]}, 1 à ${selected.range} pas. Touche une case pour le déplacer.${warning}`;
}

function describeLantern() {
  const cells = getLanternCells(state);
  if (!cells.length) return "Faisceau bloqué juste devant Watson.";
  const seen = CHARACTERS.filter(({ id }) => cells.includes(state.positions[id])).map(({ name }) => name);
  return `Éclaire ${cells.join(", ")}. Personnages éclairés : ${seen.join(", ") || "aucun"}.`;
}

function lanternControls() {
  const [heading, pad] = group("Lanterne de Watson", DIRECTIONS.map(({ id, name, arrow }) => {
    const el = button(
      arrow,
      () => send("aim-lantern", { direction: id }),
      { pressed: state.lantern === id, color: getCharacter("watson").color },
    );
    el.setAttribute("aria-label", name);
    el.title = name;
    return el;
  }));
  pad.classList.add("mr-jack-lantern");
  return [heading, pad, statusLine(describeLantern())];
}

function witnessControls() {
  const { calling, innocents, innocentsBefore } = state;
  const lines = [];
  const buttons = [button("Appel à témoins", () => send("toggle-call"), { pressed: calling })];
  if (calling) {
    const report = getWitnessReport(state);
    const names = seen => report.filter(item => item.seen === seen).map(({ id }) => getCharacter(id).name).join(", ") || "aucun";
    lines.push(`Vus : ${names(true)}.`, `Non vus : ${names(false)}.`);
    if (!innocentsBefore) {
      buttons.push(
        button("Jack est vu", () => send("testify", { seen: true })),
        button("Jack est non vu", () => send("testify", { seen: false })),
      );
    }
  }
  if (innocentsBefore) buttons.push(button("Annuler le témoignage", () => send("undo-testimony")));
  if (innocents.length) lines.push(`Innocents : ${innocents.map(id => getCharacter(id).name).join(", ")}.`);
  return [...group("Témoins", buttons), ...lines.map(statusLine)];
}

function displayControls() {
  const { rings, links, innocents } = state.settings;
  const set = (setting, value) => () => send("configure", { setting, value });
  return group("Affichage vu / non vu", [
    ...Object.entries(RING_MODE_LABELS).map(([mode, label]) => button(label, set("rings", mode), { pressed: rings === mode })),
    button("Liens entre voisins", set("links", !links), { pressed: links }),
    button("Marque des innocents", set("innocents", !innocents), { pressed: innocents }),
  ]);
}

function render() {
  // The view switcher owns `hidden`, so board-specific visibility needs its own class.
  panel.classList.toggle("modular-panel-hidden", !state);
  document.body.classList.toggle("mr-jack-tracking", Boolean(state));
  if (!state) return;
  const focusLabel = panel.contains(document.activeElement) ? document.activeElement.textContent : null;
  const heading = document.createElement("h2");
  heading.textContent = "Mr. Jack";
  statusEl.textContent = describeStatus();
  panel.replaceChildren(
    heading,
    ...group("Personnage", CHARACTERS.map(({ id, name, color }) => button(
      `${name} · ${state.positions[id]}${state.innocents.includes(id) ? " ✓" : ""}`,
      () => toggleSelection(id),
      { pressed: state.selected === id, color },
    ))),
    statusEl,
    ...lanternControls(),
    ...witnessControls(),
    ...group("Égouts fermés", MANHOLES.map(cell => button(
      cell,
      () => send("toggle-manhole", { cell }),
      { pressed: state.coveredManholes.includes(cell) },
    ))),
    ...group("Lampadaires allumés", GASLIGHTS.map(cell => button(
      cell,
      () => send("toggle-gaslight", { cell }),
      { pressed: state.litGaslights.includes(cell), color: "#facc15" },
    ))),
    ...group("Barrières de police", EXITS.map(({ id, name }) => button(
      name,
      () => send("toggle-cordon", { exit: id }),
      { pressed: state.cordons.includes(id), color: "#3b82f6" },
    ))),
    ...displayControls(),
    ...group("Partie", [button("Remettre en place de départ", () => {
      if (window.confirm("Remettre les personnages, la lanterne, les égouts, lampadaires et barrières en position de départ, et effacer les innocents ?")) send("setup");
    })]),
  );
  if (focusLabel) {
    [...panel.querySelectorAll("button")].find(el => el.textContent === focusLabel)?.focus({ preventScroll: true });
  }
}

function applySnapshot(snapshot) {
  const next = snapshot?.boardId === MR_JACK_BOARD_ID
    ? restoreState(snapshot.boardState?.mrJack)
    : null;
  if (state && next && JSON.stringify(next) === JSON.stringify(state)) return;
  state = next;
  render();
}

// Capture phase: runs before the board's own room handling. Taps that mean
// nothing here fall through, so room animations keep working.
function handleBoardTap(event) {
  if (!state || controlPanel?.dataset.activeView !== "dashboard") return;
  const cell = event.target.closest?.("[data-room-id]")?.dataset.roomId;
  if (!CELLS.has(cell)) return;
  const moved = pointerDownAt
    && Math.hypot(event.clientX - pointerDownAt[0], event.clientY - pointerDownAt[1]) > TAP_SLOP_PX;
  const occupant = CHARACTERS.find(({ id }) => state.positions[id] === cell)?.id;
  const gaslight = GASLIGHTS.includes(cell);
  if (!occupant && !gaslight && !(state.selected && CELLS.get(cell).passable)) return;
  event.preventDefault();
  event.stopPropagation();
  if (moved) return;
  if (gaslight) send("toggle-gaslight", { cell });
  else if (occupant) toggleSelection(occupant);
  else send("place", { character: state.selected, cell });
}

if (panel) {
  window.addEventListener("pointerdown", event => { pointerDownAt = [event.clientX, event.clientY]; }, true);
  document.addEventListener("click", handleBoardTap, true);
  window.TT_BEAMER_MR_JACK = { applySnapshot };
}
