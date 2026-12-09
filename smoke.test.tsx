import { test, open } from "nsh/test";

test("wide window shows docks", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  console.log("WIDE TEXTS:", JSON.stringify(app.texts()).slice(0, 600));
}, 20000);

test("drag shows preview and drop indicator", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  await app.dragAndHold("Favorites", { x: 300, y: 100 });
  await app.wait(400);
  console.log("MID-DRAG TEXTS:", JSON.stringify(app.texts()).slice(0, 700));
  await app.drop();
  await app.wait(400);
  console.log("AFTER-DROP TEXTS:", JSON.stringify(app.texts()).slice(0, 400));
}, 25000);
