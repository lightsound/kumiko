import { test, open, type App, type ViewLayout } from "nsh/test";

const close = (a: number, b: number, tolerance = 0.76) => Math.abs(a - b) <= tolerance;

function requiredLayout(app: App, selector: string): ViewLayout {
  const box = app.layout(selector);
  if (!box) throw new Error(`missing layout for ${selector}`);
  return box;
}

function tileBoxes(app: App, count: number): ViewLayout[] {
  return Array.from({ length: count }, (_, i) => requiredLayout(app, `id:favorite-tile >> nth=${i}`));
}

function expectUniformTileSize(boxes: ViewLayout[], expectedWidth: number) {
  const widths = boxes.map((b) => b.width);
  const heights = boxes.map((b) => b.height);
  if (!widths.every((w) => close(w, expectedWidth)) || !heights.every((h) => close(h, 44))) {
    throw new Error(`favorite tiles are not uniform full-row cells: widths=${widths.join(",")} heights=${heights.join(",")} expectedWidth=${expectedWidth}`);
  }
}

function expectedGridWidth(gridWidth: number) {
  const inner = gridWidth - 24;
  const cols = Math.max(1, Math.floor((inner + 8) / 52));
  return (inner - 8 * (cols - 1)) / cols;
}

test("favorite tiles share one width and fill the favorites grid row", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  const panel = requiredLayout(app, "id:favorites-panel");
  const grid = requiredLayout(app, "id:favorites-grid");
  if (!close(grid.x, panel.x) || !close(grid.width, panel.width)) {
    throw new Error(`favorites grid does not span its panel: panel=${JSON.stringify(panel)} grid=${JSON.stringify(grid)}`);
  }
  const count = app.count("id:favorite-tile");
  if (count !== 4) throw new Error(`expected 4 seeded favorite tiles, got ${count}`);
  const boxes = tileBoxes(app, count);
  const expectedWidth = expectedGridWidth(grid.width);
  expectUniformTileSize(boxes, expectedWidth);

  const firstRowY = boxes[0]?.y ?? 0;
  const lastRowY = boxes[boxes.length - 1]?.y ?? 0;
  const firstRow = boxes.filter((b) => close(b.y, firstRowY, 0.51));
  const lastRow = boxes.filter((b) => close(b.y, lastRowY, 0.51));
  const firstRowRight = Math.max(...firstRow.map((b) => b.x + b.width));
  const contentRight = grid.x + grid.width - 12;
  if (!close(firstRowRight, contentRight)) {
    throw new Error(`first row does not fill the grid: right=${firstRowRight} contentRight=${contentRight}`);
  }
  for (const b of lastRow) {
    if (!close(b.width, expectedWidth)) {
      throw new Error(`last-row tile stretched or shrank: width=${b.width} expected=${expectedWidth}`);
    }
  }
}, 20000);

test("favorite drag phantom uses the same grid cell width", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  const grid = requiredLayout(app, "id:favorites-grid");
  const row = requiredLayout(app, "New tab");
  const before = app.count("id:favorite-tile");
  const targetX = grid.x + grid.width / 2;
  const targetY = grid.y + 32;
  await app.dragAndHold("New tab", {
    x: targetX - (row.x + row.width / 2),
    y: targetY - (row.y + row.height / 2),
  });
  await app.wait(600);
  const count = app.count("id:favorite-tile");
  if (count !== before + 1) {
    await app.drop();
    throw new Error(`expected one favorite phantom during drag: before=${before} during=${count}`);
  }
  const boxes = tileBoxes(app, count);
  expectUniformTileSize(boxes, expectedGridWidth(grid.width));
  await app.drop();
}, 25000);
