import { test, open } from "nsh/test";

test("wide window shows docks", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  console.log("WIDE TEXTS:", JSON.stringify(app.texts()).slice(0, 600));
}, 20000);

test("focus ring pieces stay aligned through resize", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  const assertAligned = () => {
    const cap = app.layout("focus-ring-cap");
    const sides = app.layout("focus-ring-sides");
    if (!cap || !sides) throw new Error(`missing focus ring pieces: cap=${JSON.stringify(cap)} sides=${JSON.stringify(sides)}`);
    const close = (a: number, b: number) => Math.abs(a - b) <= 0.51;
    if (!close(cap.x, sides.x) || !close(cap.width, sides.width) || !close(cap.y + cap.height, sides.y)) {
      throw new Error(`misaligned focus ring: cap=${JSON.stringify(cap)} sides=${JSON.stringify(sides)}`);
    }
  };
  assertAligned();
  await app.setViewport(900, 700);
  assertAligned();
}, 20000);

test("drag shows preview and drop indicator", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  await app.dragAndHold("New tab", { x: 300, y: 100 });
  await app.wait(400);
  console.log("MID-DRAG TEXTS:", JSON.stringify(app.texts()).slice(0, 700));
  await app.drop();
  await app.wait(400);
  console.log("AFTER-DROP TEXTS:", JSON.stringify(app.texts()).slice(0, 400));
}, 25000);

test("split button creates a second viewport", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  const before = app.texts().filter((t: string) => t === "◫").length;
  await app.press("◫");
  await app.wait(600);
  const after = app.texts().filter((t: string) => t === "◫").length;
  console.log("SPLIT COUNT before/after:", before, after);
  if (before !== 1 || after !== 2) throw new Error(`expected 1->2 split buttons, got ${before}->${after}`);
}, 20000);

test("browser handle drag joins another viewport", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  await app.press("◫");
  await app.wait(600);
  const from = app.layout("focus-ring-cap >> nth=0");
  const to = app.layout("focus-ring-cap >> nth=1");
  if (!from || !to) throw new Error(`missing browser handles: ${JSON.stringify({ from, to })}`);
  const dx = (to.x + to.width / 2) - (from.x + from.width / 2);
  await app.drag("focus-ring-cap >> nth=0", { x: dx, y: 400 });
  await app.wait(800);
  const caps = app.count("focus-ring-cap");
  if (caps !== 1) throw new Error(`browser handle drag did not join the viewports: ${caps} groups remain`);
}, 20000);

test("alt-click moves a tab instead of activating it", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  // split first so there are two groups, then alt-click the other tab in the list
  await app.press("◫");
  await app.wait(500);
  console.log("ALTCLICK TEXTS:", JSON.stringify(app.texts()).slice(0, 300));
}, 20000);

test("vertical list drag onto viewport edge splits", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  // make a second viewport so there is a meaningful target
  await app.press("◫");
  await app.wait(600);
  // drag the first tab row far right into the second viewport's left edge zone
  await app.dragAndHold("New tab >> nth=0", { x: 700, y: 60 });
  await app.wait(700);
  console.log("LISTDRAG MID TEXTS:", JSON.stringify(app.texts().slice(-8)));
  await app.drop();
  await app.wait(700);
  console.log("LISTDRAG END TEXTS:", JSON.stringify(app.texts()).slice(0, 300));
}, 25000);
