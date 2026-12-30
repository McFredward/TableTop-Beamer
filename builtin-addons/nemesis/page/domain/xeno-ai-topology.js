// Canonical room and corridor topologies for Nemesis (Boards A & B) and
// Nemesis: Lockdown (Boards A & B) when playing with normal Intruders/Xenos.
// Verified pixel-by-pixel against the official printed board artwork and bound
// to the exact room/corridor polygon names/IDs in config/boards/nemesis-*.json.
//
// Invariant: every room assigns each corridor digit {1, 2, 3, 4} to either an
// adjacent room corridor, a Technical Corridor entrance (TC / TC-1 / TC-2), or
// (on Lockdown Side B Mars Surface buildings) a numbered orange Surface Area
// that acts as a Technical Corridor (Intruder leaves the board -> Intruder Bag).

export const XENO_AI_SUPPORTED_BOARDS = Object.freeze([
  "nemesis-board-a",
  "nemesis-board-b",
  "nemesis-lockdown-a",
  "nemesis-lockdown-b",
]);

export function isXenoAiSupportedBoard(boardId) {
  return XENO_AI_SUPPORTED_BOARDS.includes(boardId);
}

export function isLockdownBoard(boardId) {
  return boardId === "nemesis-lockdown-a" || boardId === "nemesis-lockdown-b";
}

function buildTopology({ boardId, roomCount = 21, specialRooms, tcNetworks, edges, tcExits, virtualNodes = null, surfacePaths = [] }) {
  const rooms = Object.create(null);
  for (let i = 1; i <= roomCount; i++) {
    const num = String(i).padStart(3, "0");
    rooms[num] = {
      room: num,
      special: specialRooms[num] ?? null,
      exits: [],
    };
  }
  if (virtualNodes) {
    for (const node of Object.values(virtualNodes)) {
      rooms[node.id] = {
        room: node.id,
        special: node.label,
        isVirtualSurfaceNode: true,
        center: node.center,
        radius: node.radius,
        exits: [],
      };
    }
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
      isSurfacePath: false,
      tcNetwork: null,
    }));
    rooms[b].exits.push(Object.freeze({
      to: a,
      corridorName: edge.corridorName,
      corridorRoomId: edge.corridorRoomId ?? null,
      numbers: Object.freeze([...numsB]),
      isTechnicalCorridor: false,
      isSurfacePath: false,
      tcNetwork: null,
    }));
  }
  for (const sp of surfacePaths) {
    const [a, b] = [sp.a, sp.b];
    const pathName = sp.corridorName || `${a}-${b}`;
    rooms[a].exits.push(Object.freeze({
      to: b,
      corridorName: pathName,
      corridorRoomId: null,
      numbers: Object.freeze([]),
      isTechnicalCorridor: false,
      isSurfacePath: true,
      tcNetwork: null,
    }));
    rooms[b].exits.push(Object.freeze({
      to: a,
      corridorName: pathName,
      corridorRoomId: null,
      numbers: Object.freeze([]),
      isTechnicalCorridor: false,
      isSurfacePath: true,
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
      isSurfacePath: false,
      tcNetwork: tc.tcNetwork,
    }));
  }
  for (const room of Object.values(rooms)) {
    Object.freeze(room.exits);
    Object.freeze(room);
  }
  return Object.freeze({
    boardId,
    roomCount,
    tcNetworks: Object.freeze(tcNetworks),
    specialRooms: Object.freeze(specialRooms),
    virtualNodes: virtualNodes ? Object.freeze({ ...virtualNodes }) : null,
    rooms: Object.freeze(rooms),
    edges: Object.freeze(edges.map(e => Object.freeze({ ...e }))),
    surfacePaths: Object.freeze(surfacePaths.map(p => Object.freeze({ ...p }))),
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

const LOCKDOWN_A_TOPOLOGY = buildTopology({
  boardId: "nemesis-lockdown-a",
  roomCount: 27,
  tcNetworks: ["TC"],
  specialRooms: {
    "001": "Elevator Dock S-01 (Section 1)",
    "002": "Section 1 Surface Airlock",
    "004": "Fixed Facility Room / CSS Hatch (Section 1)",
    "005": "Stairs (Section 1 <-> Section 2)",
    "006": "Stairs (Section 1 <-> Section 2)",
    "010": "Elevator Dock S-02 (Section 2)",
    "012": "Isolation Room (Section 2)",
    "016": "Stairs (Section 2 <-> Section 3)",
    "017": "Stairs (Section 2 <-> Section 3)",
    "018": "Fixed Facility Room / Hatch (Section 3)",
    "022": "Elevator Dock S-03 (Section 3)",
    "025": "Fixed Facility Room / CSS Hatch (Section 3)",
  },
  edges: [
    { a: "001", b: "002", numbers: [1], corridorName: "001-002" },
    { a: "001", b: "003", numbers: [2], corridorName: "001-003" },
    { a: "001", b: "006", numbers: [3, 4], corridorName: "001-006" },
    { a: "002", b: "004", numbers: [2], corridorName: "002-004" },
    { a: "003", b: "004", numbers: [3, 4], corridorName: "003-004" },
    { a: "005", b: "004", numbers: [1], corridorName: "005-004" },
    { a: "005", b: "009", numbers: [4], corridorName: "005-009" },
    { a: "006", b: "010", numbers: [1, 2], corridorName: "006-010" },
    { a: "007", b: "008", numbers: [1], corridorName: "007-008" },
    { a: "007", b: "011", numbers: [4], corridorName: "007-011" },
    { a: "007", b: "012", numbers: [2], corridorName: "007-012" },
    { a: "008", b: "009", numbers: [2, 3], corridorName: "008-009" },
    { a: "008", b: "012", numbers: [4], corridorName: "008-012" },
    { a: "009", b: "013", numbers: [1], corridorName: "009-013" },
    { a: "010", b: "011", numbers: [3], corridorName: "010-011" },
    { a: "010", b: "016", numbers: [4], corridorName: "010-016" },
    { a: "011", b: "014", numbers: [1, 2], corridorName: "011-014" },
    { a: "012", b: "014", numbers: [3], corridorName: "012-014" },
    { a: "012", b: "015", numbers: [1], corridorName: "012-015" },
    { a: "013", b: "015", numbers: [2], corridorName: "013-015" },
    { a: "013", b: "017", numbers: [3, 4], corridorName: "013-017" },
    { a: "016", b: "022", numbers: [1], corridorName: "016-022" },
    { a: "017", b: "021", numbers: [1, 2], corridorName: "017-021" },
    { a: "018", b: "019", numbers: [1, 2], corridorName: "018-019" },
    { a: "018", b: "022", numbers: [3, 4], corridorName: "018-022" },
    { a: "019", b: "020", numbers: [4], corridorName: "019-020" },
    { a: "020", b: "024", numbers: [1], corridorName: "020-024" },
    { a: "020", b: "025", numbers: [3], corridorName: "020-025" },
    { a: "021", b: "025", numbers: [4], corridorName: "021-025" },
    { a: "022", b: "023", numbers: [2], corridorName: "022-023" },
    { a: "023", b: "024", numbers: [3, 4], corridorName: "023-024" },
    { a: "024", b: "026", numbers: [2], corridorName: "024-026" },
    { a: "025", b: "026", numbers: [1], corridorName: "025-026" },
    { a: "025", b: "027", numbers: [2], corridorName: "025-027" },
    { a: "026", b: "027", numbers: [3, 4], corridorName: "026-027" },
  ],
  tcExits: [
    { room: "002", numbers: [3, 4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "003", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "005", numbers: [2, 3], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "007", numbers: [3], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "014", numbers: [4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "015", numbers: [3, 4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "016", numbers: [2, 3], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "019", numbers: [3], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "020", numbers: [2], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "021", numbers: [3], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "023", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "027", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
  ],
});

// Exact normalized board coordinates for Nemesis: Lockdown Side B exterior Mars Surface
// Crossroads (Kreuzungen) & Bunker (not in board roomCatalog polygons, verified against HD board artwork).
export const LOCKDOWN_B_SURFACE_NODES = Object.freeze({
  "CR-1": Object.freeze({
    id: "CR-1",
    shortTag: "CR-1",
    label: "West Crossroads (Mars Surface)",
    center: Object.freeze([0.3044, 0.3456]),
    radius: 0.036,
  }),
  "CR-2": Object.freeze({
    id: "CR-2",
    shortTag: "CR-2",
    label: "Central Crossroads (Mars Surface)",
    center: Object.freeze([0.3757, 0.2587]),
    radius: 0.036,
  }),
  "CR-3": Object.freeze({
    id: "CR-3",
    shortTag: "CR-3",
    label: "East Crossroads (Mars Surface)",
    center: Object.freeze([0.4891, 0.2287]),
    radius: 0.036,
  }),
  BUNKER: Object.freeze({
    id: "BUNKER",
    shortTag: "BNK",
    label: "Mars Bunker (Surface)",
    center: Object.freeze([0.365, 0.068]),
    radius: 0.048,
  }),
});

const LOCKDOWN_B_TOPOLOGY = buildTopology({
  boardId: "nemesis-lockdown-b",
  roomCount: 27,
  tcNetworks: ["TC"],
  virtualNodes: LOCKDOWN_B_SURFACE_NODES,
  surfacePaths: [
    // Exterior numberless Mars Surface Paths connecting Exit Rooms, Crossroads, and Bunker
    { a: "004", b: "CR-1", corridorName: "004-CR-1" },
    { a: "009", b: "CR-1", corridorName: "009-CR-1" },
    { a: "CR-1", b: "CR-2", corridorName: "CR-1-CR-2" },
    { a: "BUNKER", b: "CR-2", corridorName: "BUNKER-CR-2" },
    { a: "016", b: "CR-2", corridorName: "016-CR-2" },
    { a: "CR-2", b: "CR-3", corridorName: "CR-2-CR-3" },
    { a: "005", b: "CR-3", corridorName: "005-CR-3" },
    { a: "023", b: "CR-3", corridorName: "023-CR-3" },
  ],
  specialRooms: {
    "001": "Mars Surface Building 1 (Area #2)",
    "002": "Mars Surface Building 1 (Area #2)",
    "003": "Mars Surface Building 1 Central (Area #2)",
    "004": "Mars Surface Building 1 Airlock (Area #2)",
    "005": "Mars Surface Building 2 (Area #4)",
    "006": "Mars Surface Building 2 Fixed Room (Area #4)",
    "007": "Mars Surface Building 2 (Area #4)",
    "008": "Mars Surface Building 2 (Area #4)",
    "009": "Section 1 Surface Airlock",
    "012": "Fixed Facility Room (Section 1)",
    "014": "Elevator Dock S-01 (Section 1)",
    "015": "Stairs (Section 1 <-> Section 2)",
    "016": "Section 2 Surface Airlock (Area #1)",
    "017": "Isolation Room (Section 2, Area #1)",
    "018": "Fixed Facility Room (Section 2)",
    "021": "Elevator Dock S-02 (Section 2)",
    "022": "Stairs (Section 2 <-> Section 3)",
    "023": "Section 3 Surface Airlock",
    "024": "Fixed Facility Room (Section 3)",
    "027": "Elevator Dock S-03 (Section 3)",
  },
  edges: [
    { a: "001", b: "002", numbers: [4], corridorName: "001-002" },
    { a: "001", b: "003", numbers: [1], corridorName: "001-003" },
    { a: "001", b: "004", numbers: [3], corridorName: "001-004" },
    { a: "002", b: "003", numbers: [3], corridorName: "002-003" },
    { a: "002", b: "004", numbers: [1], corridorName: "002-004" },
    { a: "004", b: "003", numbers: [4], corridorName: "004-003" },
    { a: "005", b: "006", numbers: [1, 2], corridorName: "005-006" },
    { a: "005", b: "008", numbers: [3], corridorName: "005-008" },
    { a: "006", b: "007", numbers: [3], corridorName: "006-007" },
    { a: "007", b: "008", numbers: [2], corridorName: "007-008" },
    { a: "009", b: "010", numbers: [2, 3], corridorName: "009-010" },
    { a: "009", b: "012", numbers: [1], corridorName: "009-012" },
    { a: "009", b: "013", numbers: [4], corridorName: "009-013" },
    { a: "010", b: "011", numbers: [4], corridorName: "010-011" },
    { a: "011", b: "014", numbers: [3], corridorName: "011-014" },
    { a: "012", b: "013", numbers: [2, 3], corridorName: "012-013" },
    { a: "012", b: "014", numbers: [4], corridorName: "012-014" },
    { a: "014", b: "015", numbers: [1, 2], corridorName: "014-015" },
    { a: "015", b: "021", numbers: [4], corridorName: "015-021" },
    { a: "016", b: "017", numbers: [3, 4], corridorName: "016-017" },
    { a: "016", b: "019", numbers: [2], corridorName: "016-019" },
    { a: "017", b: "018", numbers: [2], corridorName: "017-018" },
    { a: "018", b: "019", numbers: [3], corridorName: "018-019" },
    { a: "018", b: "020", numbers: [4], corridorName: "018-020" },
    { a: "019", b: "020", numbers: [1], corridorName: "019-020" },
    { a: "020", b: "021", numbers: [2, 3], corridorName: "020-021" },
    { a: "021", b: "022", numbers: [1], corridorName: "021-022" },
    { a: "022", b: "027", numbers: [3, 4], corridorName: "022-027" },
    { a: "023", b: "024", numbers: [1, 2], corridorName: "023-024" },
    { a: "023", b: "026", numbers: [3, 4], corridorName: "023-026" },
    { a: "024", b: "025", numbers: [3, 4], corridorName: "024-025" },
    { a: "025", b: "027", numbers: [2], corridorName: "025-027" },
    { a: "026", b: "027", numbers: [1], corridorName: "026-027" },
  ],
  tcExits: [
    // Mars Surface Building 1 -> Orange Surface Area #2 (acts as Technical Corridor -> Bag)
    { room: "001", numbers: [2], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-2" },
    { room: "002", numbers: [2], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-2" },
    { room: "003", numbers: [2], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-2" },
    { room: "004", numbers: [2], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-2" },
    // Mars Surface Building 2 -> Orange Surface Area #4 (acts as Technical Corridor -> Bag)
    { room: "005", numbers: [4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-4" },
    { room: "006", numbers: [4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-4" },
    { room: "007", numbers: [4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-4" },
    { room: "008", numbers: [4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-4" },
    // Section 2 Surface Building -> Orange Surface Area #1 (acts as Technical Corridor -> Bag)
    { room: "016", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-1" },
    { room: "017", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-1" },
    // Indoor Technical Corridor exits
    { room: "007", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "008", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "010", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "011", numbers: [1, 2], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "013", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "015", numbers: [3], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "018", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "019", numbers: [4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "022", numbers: [2], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "025", numbers: [1], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    { room: "026", numbers: [2], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "default" },
    // All 3 Mars Surface Crossroads connect to Surface Areas #1..#4 (numbered movement -> Bag)
    { room: "CR-1", numbers: [1, 2, 3, 4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-all" },
    { room: "CR-2", numbers: [1, 2, 3, 4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-all" },
    { room: "CR-3", numbers: [1, 2, 3, 4], tcRoomName: "TC", tcRoomId: "room-64", tcNetwork: "surface-area-all" },
  ],
});

const TOPOLOGIES = new Map([
  ["nemesis-board-a", BOARD_A_TOPOLOGY],
  ["nemesis-board-b", BOARD_B_TOPOLOGY],
  ["nemesis-lockdown-a", LOCKDOWN_A_TOPOLOGY],
  ["nemesis-lockdown-b", LOCKDOWN_B_TOPOLOGY],
]);

export function getBoardTopology(boardId) {
  return TOPOLOGIES.get(boardId) ?? null;
}

export function getVirtualSurfaceNodes(boardId) {
  return TOPOLOGIES.get(boardId)?.virtualNodes ?? null;
}

export function getVirtualSurfaceNode(boardId, nodeId) {
  const nodes = getVirtualSurfaceNodes(boardId);
  if (!nodes) return null;
  const key = normalizeRoomNumber(nodeId);
  return key ? (nodes[key] ?? null) : null;
}

export function normalizeRoomNumber(value, maxRoom = 27) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= maxRoom) {
    return String(value).padStart(3, "0");
  }
  const str = String(value ?? "").trim().toUpperCase();
  if (str === "TC" || str === "TC-1" || str === "TC-2") return str;
  const crMatch = /^(?:CR|CROSSROADS?|KREUZUNG)[\s_-]*([1-3])$/.exec(str);
  if (crMatch) return `CR-${crMatch[1]}`;
  if (str === "WEST CROSSROADS" || str === "CROSSROADS WEST") return "CR-1";
  if (str === "CENTRAL CROSSROADS" || str === "CENTER CROSSROADS" || str === "MIDDLE CROSSROADS") return "CR-2";
  if (str === "EAST CROSSROADS" || str === "CROSSROADS EAST") return "CR-3";
  if (/^(?:MARS[\s_-]*)?(?:BUNKER|BNK)$/.test(str)) return "BUNKER";
  if (/^(?:AREA[\s_-]*[1-4]|SURFACE(?:[\s_-]*AREA)?(?:[\s_-]*[1-4])?)$/.test(str)) return "TC";
  const match = /^(?:ROOM[\s_-]*)?0*(\d{1,2})$/i.exec(str);
  if (!match) return null;
  const n = Number(match[1]);
  return n >= 1 && n <= maxRoom ? String(n).padStart(3, "0") : null;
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
  const lines = [`Board: ${boardId} (Rooms 001..${String(topology.roomCount).padStart(3, "0")})`];
  for (let i = 1; i <= topology.roomCount; i++) {
    const num = String(i).padStart(3, "0");
    const r = topology.rooms[num];
    const tag = r.special ? ` (${r.special})` : "";
    const exits = r.exits.map(e => {
      if (e.isSurfacePath) return `PATH->${e.to}[SURFACE-PATH]`;
      const tcTag = e.isTechnicalCorridor
        ? (e.tcNetwork?.startsWith("surface-area-") ? "[SURFACE-AREA->BAG]" : "[TC]")
        : "";
      return `#${e.numbers.join("/")}->${e.to}${tcTag}`;
    }).join(", ");
    lines.push(`Room ${num}${tag}: ${exits}`);
  }
  if (topology.virtualNodes) {
    lines.push("Mars Surface Exterior Nodes (connected via numberless Paths — Move=ANY / Coordinated Hunt / Character Surface movement):");
    for (const node of Object.values(topology.virtualNodes)) {
      const r = topology.rooms[node.id];
      const exits = r.exits.map(e => (e.isSurfacePath ? `PATH->${e.to}` : `#${e.numbers.join("/")}->${e.to}[SURFACE-AREA->BAG]`)).join(", ");
      lines.push(`${node.id} (${node.label}): ${exits}`);
    }
  }
  return lines.join("\n");
}

// Self-verification helper for unit tests.
export function validateBoardTopology(boardId) {
  const topology = getBoardTopology(boardId);
  if (!topology) return [`Unknown board ${boardId}`];
  const errors = [];
  for (let i = 1; i <= topology.roomCount; i++) {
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
