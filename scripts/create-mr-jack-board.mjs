// Creates the Mr. Jack (London, revised edition) board from your own board image.
// The artwork is copyrighted, so neither the image nor the board file is tracked.
//
// Usage: node scripts/create-mr-jack-board.mjs <board-image.jpg|png|webp>
//
// The image must be straight, cropped to the playing area (without the turn
// track), with the yellow edge at the bottom.

import { copyFile, mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CELLS, MR_JACK_BOARD_ID } from "../src/app/lib/domain/mr-jack.js";

const image = process.argv[2];
const extension = path.extname(image ?? "").toLowerCase();
if (![".jpg", ".jpeg", ".png", ".webp"].includes(extension) || !(await stat(image).catch(() => null))?.isFile()) {
  console.error("Usage: node scripts/create-mr-jack-board.mjs <board-image.jpg|png|webp>");
  process.exit(1);
}

const boardsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "config", "boards");
const boardFile = path.join(boardsDir, `${MR_JACK_BOARD_ID}.json`);
if (await stat(boardFile).catch(() => null)) {
  console.error(`${boardFile} already exists. Delete it first to recreate the board.`);
  process.exit(1);
}

const assetName = `${MR_JACK_BOARD_ID}${extension}`;
await mkdir(path.join(boardsDir, "assets"), { recursive: true });
await copyFile(image, path.join(boardsDir, "assets", assetName));

const emptyFx = { selectedAnimationId: "", animations: [] };
const board = {
  schema: "tt-beamer.board.v2",
  boardId: MR_JACK_BOARD_ID,
  metadata: {
    name: "Mr. Jack",
    imageSrc: `/config/boards/assets/${assetName}`,
    source: "catalog-image",
  },
  roomCatalog: [...CELLS.values()]
    .filter(cell => cell.type !== "building")
    .map(cell => ({ id: cell.id, name: cell.id, polygon: cell.polygon })),
  roomClusters: [],
  insideFx: emptyFx,
  outsideFx: { enabled: false, ...emptyFx },
  roomFx: emptyFx,
  playAreas: [{ id: "play-area-1", name: "Play Area 1", polygon: [[0, 0], [1, 0], [1, 1], [0, 1]] }],
  selectedPlayAreaId: "play-area-1",
  videoCodec: "h264",
};
await writeFile(boardFile, `${JSON.stringify({
  schema: "tt-beamer.board-import.v1",
  importedAt: new Date().toISOString(),
  board,
}, null, 2)}\n`);
console.log(`Created ${boardFile} (${board.roomCatalog.length} cells). Restart TT-Beamer to load it.`);
