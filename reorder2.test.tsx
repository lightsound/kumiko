import { test, open } from "nsh/test";

test("in-list reorder applies on drop", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  // make a second tab so a reorder is meaningful
  await app.press("+");
  await app.wait(600);
  console.log("REORDER2 rows before:", JSON.stringify(app.texts().filter((t: string) => t.includes("tab")).slice(0, 6)));
  // drag the first row down past the second — should swap them
  await app.dragAndHold("New tab >> nth=0", { x: 8, y: 60 });
  await app.wait(500);
  await app.drop();
  await app.wait(500);
  console.log("REORDER2 done");
}, 25000);
