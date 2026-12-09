// Canonical room and corridor topologies for classic Nemesis boards A & B.
// Verified pixel-by-pixel against the official printed board artwork and bound
// to the exact room/corridor polygon names/IDs in nemesis-board-a.json & nemesis-board-b.json.
//
// Nemesis invariant: every room (001..021) assigns each corridor digit {1, 2, 3, 4}
// to either an adjacent room corridor or a Technical Corridor entrance (TC / TC-1 / TC-2).

export const XENO_AI_SUPPORTED_BOARDS = Object.freeze(["nemesis-board-a", "nemesis-board-b"]);

export function isXenoAiSupportedBoard(boardId) {
  return XENO_AI_SUPPORTED_BOARDS.includes(boardId);
}

function buildTopology({ boardId, specialRooms, tcNetworks, edges, tcExits }) {
  const rooms = Object.create(null);
  for (let i = 1; i <= 21; i++) {
    const num = String(i).padStart(3, "0");
    rooms[num] = {
      room: num,
      special: specialRooms[num] ?? null,
      exits: [],
    };
  }
  for (const edge of edges) {
    const [a, b] = [edge.a, edge.b];
    const numsA = edge.numbersA ?? edge.numbers;
    const numsB = edge.numbersB ?? edge.numbers;
    rooms[a].exits.push(Object.freeze({
      to: b,
      corridorName: edge.corridorName,
      corridorRoomId: edge.corridorRoomId ?? null,
      numbers: Object.freeze([...numsA]),
      isTechnicalCorridor: false,
      tcNetwork: null,
    }));
    rooms[b].exits.push(Object.freeze({
      to: a,
      corridorName: edge.corridorName,
      corridorRoomId: edge.corridorRoomId ?? null,
      numbers: Object.freeze([...numsB]),
      isTechnicalCorridor: false,
      tcNetwork: null,
    }));
  }
  for (const tc of tcExits) {
    rooms[tc.room].exits.push(Object.freeze({
      to: tc.tcRoomName,
      corridorName: tc.tcRoomName,
      corridorRoomId: tc.tcRoomId ?? null,
      numbers: Object.freeze([...tc.numbers]),
      isTechnicalCorridor: true,
      tcNetwork: tc.tcNetwork,
    }));
  }
  for (const room of Object.values(rooms)) {
    Object.freeze(room.exits);
    Object.freeze(room);
  }
  return Object.freeze({
    boardId,
    tcNetworks: Object.freeze(tcNetworks),
    specialRooms: Object.freeze(specialRooms),
    rooms: Object.freeze(rooms),
    edges: Object.freeze(edges.map(e => Object.freeze({ ...e }))),
  });
}

const BOARD_A_TOPOLOGY = buildTopology({
  boardId: "nemesis-board-a",
  tcNetworks: ["TC"],
  specialRooms: {
    "001": "Cockpit",
    "011": "Hibernatorium",
    "019": "Engine #3",
    "020": "Engine #2",
    "021": "Engine #1",
  },
  edges: [
    { a: "001", b: "002", numbers: [3], corridorName: "001-002" },
    { a: "001", b: "003", numbers: [1, 2], corridorName: "001-003" },
    { a: "001", b: "004", numbers: [4], corridorName: "001-004" },
    { a: "002", b: "006", numbers: [4], corridorName: "002-006" },
    { a: "003", b: "007", numbers: [3, 4], corridorName: "003-007" },
    { a: "004", b: "008", numbers: [1], corridorName: "004-008" },
    { a: "005", b: "006", numbers: [3], corridorName: "005-006" },
    { a: "005", b: "010", numbers: [1, 2], corridorName: "005-010" },
    { a: "006", b: "007", numbers: [1], corridorName: "006-007" },
    { a: "006", b: "011", numbers: [2], corridorName: "006-011" },
    { a: "007", b: "008", numbers: [2], corridorName: "007-008" },
    { a: "008", b: "009", numbers: [4], corridorName: "008-009" },
    { a: "008", b: "011", numbers: [3], corridorName: "008-011" },
    { a: "009", b: "012", numbers: [1, 2], corridorName: "009-012" },
    { a: "010", b: "013", numbers: [3, 4], corridorName: "010-013" },
    { a: "011", b: "014", numbers: [4], corridorName: "011-014" },
    { a: "011", b: "015", numbers: [1], corridorName: "011-015" },
    { a: "012", b: "016", numbers: [3, 4], corridorName: "012-016" },
    { a: "013", b: "014", numbers: [1], corridorName: "013-014" },
    { a: "013", b: "019", numbers: [2], corridorName: "013-019" },
    { a: "014", b: "017", numbers: [2], corridorName: "014-017" },
    { a: "015", b: "016", numbers: [2], corridorName: "015-016" },
    { a: "015", b: "018", numbers: [3], corridorName: "015-018" },
    { a: "016", b: "021", numbers: [1], corridorName: "016-021" },
    { a: "017", b: "019", numbers: [1], corridorName: "019-017" },
    { a: "017", b: "020", numbers: [3, 4], corridorName: "017-020" },
    { a: "018", b: "020", numbers: [1, 2], corridorName: "018-020" },
    { a: "018", b: "021", numbers: [4], corridorName: "018-021" },
  ],
  tcExits: [
    { room: "002", numbers: [1, 2], tcRoomName: "TC", tcRoomId: "room-54", tcNetwork: "default" },
    { room: "004", numbers: [2, 3], tcRoomName: "TC", tcRoomId: "room-54", tcNetwork: "default" },
    { room: "005", numbers: [4], tcRoomName: "TC", tcRoomId: "room-54", tcNetwork: "default" },
    { room: "009", numbers: [3], tcRoomName: "TC", tcRoomId: "room-54", tcNetwork: "default" },
    { room: "014", numbers: [3], tcRoomName: "TC", tcRoomId: "room-54", tcNetwork: "default" },
    { room: "015", numbers: [4], tcRoomName: "TC", tcRoomId: "room-54", tcNetwork: "default" },
    { room: "019", numbers: [3, 4], tcRoomName: "TC", tcRoomId: "room-54", tcNetwork: "default" },
    { room: "021", numbers: [2, 3], tcRoomName: "TC", tcRoomId: "room-54", tcNetwork: "default" },
  ],
});

const BOARD_B_TOPOLOGY = buildTopology({
  boardId: "nemesis-board-b",
  tcNetworks: ["TC-1", "TC-2"],
  specialRooms: {
    "002": "Cockpit",
    "007": "Evacuation Section A",
    "008": "Hibernatorium",
    "009": "Evacuation Section B",
    "018": "Engine #3",
    "019": "Engine #2",
    "020": "Engine #1",
  },
  edges: [
    { a: "001", b: "002", numbers: [1, 2], corridorName: "001-002" },
    { a: "001", b: "004", numbers: [3], corridorName: "001-004" },
    { a: "002", b: "003", numbers: [3, 4], corridorName: "002-003" },
    { a: "003", b: "006", numbers: [2], corridorName: "003-006" },
    { a: "004", b: "005", numbers: [4], corridorName: "004-005" },
    { a: "004", b: "007", numbers: [1], corridorName: "004-007" },
    { a: "004", b: "010", numbers: [2], corridorName: "004-010" },
    // Board B double corridor between 005 and 008: room-29 is upper (#1), room-31 is lower (#2)
    { a: "005", b: "008", numbers: [1], corridorName: "005-008", corridorRoomId: "room-29" },
    { a: "005", b: "008", numbers: [2], corridorName: "005-008", corridorRoomId: "room-31" },
    { a: "005", b: "006", numbers: [3], corridorName: "005-006" },
    { a: "006", b: "009", numbers: [4], corridorName: "006-009" },
    { a: "006", b: "012", numbers: [1], corridorName: "006-012" },
    { a: "008", b: "010", numbers: [3], corridorName: "008-010" },
    { a: "008", b: "012", numbers: [4], corridorName: "008-012" },
    { a: "010", b: "014", numbers: [4], corridorName: "010-014" },
    // Double corridor between 011 and 013
    { a: "011", b: "013", numbers: [3], corridorName: "011-013-1" },
    { a: "011", b: "013", numbers: [4], corridorName: "011-013-2" },
    { a: "012", b: "016", numbers: [3], corridorName: "012-016" },
    { a: "013", b: "014", numbers: [1], corridorName: "013-014" },
    { a: "013", b: "016", numbers: [2], corridorName: "013-016" },
    { a: "014", b: "015", numbers: [2], corridorName: "014-015" },
    { a: "014", b: "017", numbers: [3], corridorName: "014-017" },
    { a: "015", b: "016", numbers: [1], corridorName: "015-016" },
    { a: "015", b: "019", numbers: [3, 4], corridorName: "015-019" },
    { a: "016", b: "021", numbers: [4], corridorName: "016-021" },
    // Double corridor between 017 and 018
    { a: "017", b: "018", numbers: [1, 2], corridorName: "017-018-1" },
    { a: "017", b: "018", numbers: [4], corridorName: "017-018-2" },
    // Double corridor between 020 and 021
    { a: "020", b: "021", numbers: [2, 3], corridorName: "020-021-1" },
    { a: "020", b: "021", numbers: [1], corridorName: "020-021-2" },
  ],
  tcExits: [
    { room: "001", numbers: [4], tcRoomName: "TC-1", tcRoomId: "room-62", tcNetwork: "red" },
    { room: "003", numbers: [1], tcRoomName: "TC-2", tcRoomId: "room-63", tcNetwork: "blue" },
    { room: "007", numbers: [2, 3], tcRoomName: "TC-1", tcRoomId: "room-62", tcNetwork: "red" },
    { room: "007", numbers: [4], tcRoomName: "TC-2", tcRoomId: "room-63", tcNetwork: "blue" },
    { room: "009", numbers: [3], tcRoomName: "TC-1", tcRoomId: "room-62", tcNetwork: "red" },
    { room: "009", numbers: [1, 2], tcRoomName: "TC-2", tcRoomId: "room-63", tcNetwork: "blue" },
    { room: "010", numbers: [1], tcRoomName: "TC-1", tcRoomId: "room-62", tcNetwork: "red" },
    { room: "011", numbers: [1], tcRoomName: "TC-1", tcRoomId: "room-62", tcNetwork: "red" },
    { room: "011", numbers: [2], tcRoomName: "TC-2", tcRoomId: "room-63", tcNetwork: "blue" },
    { room: "012", numbers: [2], tcRoomName: "TC-2", tcRoomId: "room-63", tcNetwork: "blue" },
    { room: "018", numbers: [3], tcRoomName: "TC-1", tcRoomId: "room-62", tcNetwork: "red" },
    { room: "019", numbers: [1], tcRoomName: "TC-1", tcRoomId: "room-62", tcNetwork: "red" },
    { room: "019", numbers: [2], tcRoomName: "TC-2", tcRoomId: "room-63", tcNetwork: "blue" },
    { room: "020", numbers: [4], tcRoomName: "TC-2", tcRoomId: "room-63", tcNetwork: "blue" },
  ],
});

const TOPOLOGIES = new Map([
  ["nemesis-board-a", BOARD_A_TOPOLOGY],
  ["nemesis-board-b", BOARD_B_TOPOLOGY],
]);

export function getBoardTopology(boardId) {
  return TOPOLOGIES.get(boardId) ?? null;
}

export function normalizeRoomNumber(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 21) {
    return String(value).padStart(3, "0");
  }
  const str = String(value ?? "").trim().toUpperCase();
  if (str === "TC" || str === "TC-1" || str === "TC-2") return str;
  const match = /^(?:ROOM[\s_-]*)?0*(\d{1,2})$/i.exec(str);
  if (!match) return null;
  const n = Number(match[1]);
  return n >= 1 && n <= 21 ? String(n).padStart(3, "0") : null;
}

export function getLegalMovesFromRoom(boardId, fromRoom, moveDirection) {
  const topology = getBoardTopology(boardId);
  const roomKey = normalizeRoomNumber(fromRoom);
  if (!topology || !roomKey || !topology.rooms[roomKey]) return [];
  const exits = topology.rooms[roomKey].exits;
  if (moveDirection === "ANY" || moveDirection === null || moveDirection === undefined) {
    return exits.map(exit => ({
      from: roomKey,
      to: exit.to,
      corridorName: exit.corridorName,
      corridorRoomId: exit.corridorRoomId,
      corridorNumbers: exit.numbers,
      isTechnicalCorridor: exit.isTechnicalCorridor,
      tcNetwork: exit.tcNetwork,
    }));
  }
  const num = Number(moveDirection);
  if (!Number.isInteger(num) || num < 1 || num > 4) return [];
  return exits
    .filter(exit => exit.numbers.includes(num))
    .map(exit => ({
      from: roomKey,
      to: exit.to,
      corridorName: exit.corridorName,
      corridorRoomId: exit.corridorRoomId,
      corridorNumbers: exit.numbers,
      matchedNumber: num,
      isTechnicalCorridor: exit.isTechnicalCorridor,
      tcNetwork: exit.tcNetwork,
    }));
}

export function getNeighborRooms(boardId, room) {
  const topology = getBoardTopology(boardId);
  const roomKey = normalizeRoomNumber(room);
  if (!topology || !roomKey || !topology.rooms[roomKey]) return [];
  const seen = new Set();
  const neighbors = [];
  for (const exit of topology.rooms[roomKey].exits) {
    if (exit.isTechnicalCorridor || seen.has(exit.to)) continue;
    seen.add(exit.to);
    neighbors.push(exit.to);
  }
  return neighbors.sort();
}

export function findCorridorBetween(boardId, fromRoom, toRoom, preferredNumber = null) {
  const topology = getBoardTopology(boardId);
  const a = normalizeRoomNumber(fromRoom);
  const b = normalizeRoomNumber(toRoom);
  if (!topology || !a || !b || !topology.rooms[a]) return null;
  const matches = topology.rooms[a].exits.filter(exit => exit.to === b);
  if (!matches.length) return null;
  if (preferredNumber !== null && preferredNumber !== "ANY") {
    const exact = matches.find(exit => exit.numbers.includes(Number(preferredNumber)));
    if (exact) return exact;
  }
  return matches[0];
}

export function shortestPathRooms(boardId, fromRoom, toRoom) {
  const topology = getBoardTopology(boardId);
  const start = normalizeRoomNumber(fromRoom);
  const goal = normalizeRoomNumber(toRoom);
  if (!topology || !start || !goal || !topology.rooms[start] || !topology.rooms[goal]) return null;
  if (start === goal) return [start];
  const queue = [[start]];
  const visited = new Set([start]);
  while (queue.length) {
    const path = queue.shift();
    const cur = path[path.length - 1];
    for (const next of getNeighborRooms(boardId, cur)) {
      if (next === goal) return [...path, next];
      if (!visited.has(next)) {
        visited.add(next);
        queue.push([...path, next]);
      }
    }
  }
  return null;
}

export function formatTopologyForPrompt(boardId) {
  const topology = getBoardTopology(boardId);
  if (!topology) return "";
  const lines = [`Board: ${boardId}`];
  for (let i = 1; i <= 21; i++) {
    const num = String(i).padStart(3, "0");
    const r = topology.rooms[num];
    const tag = r.special ? ` (${r.special})` : "";
    const exits = r.exits.map(e => `#${e.numbers.join("/")}->${e.to}${e.isTechnicalCorridor ? "[TC]" : ""}`).join(", ");
    lines.push(`Room ${num}${tag}: ${exits}`);
  }
  return lines.join("\n");
}

// Self-verification helper for unit tests.
export function validateBoardTopology(boardId) {
  const topology = getBoardTopology(boardId);
  if (!topology) return [`Unknown board ${boardId}`];
  const errors = [];
  for (let i = 1; i <= 21; i++) {
    const num = String(i).padStart(3, "0");
    const room = topology.rooms[num];
    const seen = new Map();
    for (const exit of room.exits) {
      for (const d of exit.numbers) {
        if (seen.has(d)) errors.push(`${boardId} room ${num} duplicates corridor #${d}`);
        seen.set(d, exit.to);
      }
    }
    for (const d of [1, 2, 3, 4]) {
      if (!seen.has(d)) errors.push(`${boardId} room ${num} missing corridor #${d}`);
    }
  }
  return errors;
}
