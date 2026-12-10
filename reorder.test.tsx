import { test, open } from "nsh/test";

test("in-list reorder drag stays responsive", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  // small vertical drag inside the vertical list: crosses into reorder-preview
  // territory (the exact path that froze the real app). a freeze shows up as a
  // timeout here.
  await app.dragAndHold("New tab >> nth=0", { x: 10, y: 46 });
  await app.wait(500);
  console.log("REORDER mid-drag survived");
  await app.dragAndHold("New tab >> nth=0", { x: 10, y: 24 });
  await app.wait(400);
  console.log("REORDER second move survived");
  await app.drop();
  await app.wait(400);
  console.log("REORDER drop survived — app responsive");
  // still responsive: the tab bar text is queryable
  const t = app.texts();
  console.log("REORDER texts after:", JSON.stringify(t.slice(0, 5)));
}, 25000);
