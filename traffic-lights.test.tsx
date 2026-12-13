import { test, open, type App, type ViewLayout } from "nsh/test";
import { v5StorageOf } from "./test-persistence-seed";

function requiredLayout(app: App, selector: string): ViewLayout {
  const box = app.layout(selector);
  if (!box) throw new Error(`missing layout for ${selector}`);
  return box;
}

function expectInside(inner: ViewLayout, outer: ViewLayout, label: string) {
  if (inner.x < outer.x || inner.y < outer.y || inner.x + inner.width > outer.x + outer.width || inner.y + inner.height > outer.y + outer.height) {
    throw new Error(`${label} escaped the title strip: outer=${JSON.stringify(outer)} inner=${JSON.stringify(inner)}`);
  }
}

test("left dock title strip keeps panels below the window controls", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  const bar = requiredLayout(app, "id:traffic-light-titlebar");
  const wordmark = requiredLayout(app, "text:kumiko");
  const panel = requiredLayout(app, "id:favorites-panel");
  if (app.layout("id:window-titlebar")) {
    throw new Error("window fallback strip is visible while the left dock covers the controls");
  }
  if (bar.width < 200) {
    throw new Error(`title strip does not span the left dock: ${JSON.stringify(bar)}`);
  }
  expectInside(wordmark, bar, "wordmark");
  if (panel.y < bar.y + bar.height) {
    throw new Error(`panel overlaps the title strip: bar=${JSON.stringify(bar)} panel=${JSON.stringify(panel)}`);
  }
}, 20000);

test("compact width keeps a window title strip over the center panel", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  await app.setViewport(500, 800);
  await app.wait(500);
  const bar = requiredLayout(app, "id:window-titlebar");
  const wordmark = requiredLayout(app, "text:kumiko");
  const address = requiredLayout(app, "id:addr");
  if (bar.width < 480) {
    throw new Error(`compact title strip does not span the window: ${JSON.stringify(bar)}`);
  }
  expectInside(wordmark, bar, "wordmark");
  if (address.y < bar.y + bar.height) {
    throw new Error(`center panel overlaps the compact title strip: bar=${JSON.stringify(bar)} address=${JSON.stringify(address)}`);
  }
  await app.setViewport(1200, 800);
  await app.wait(400);
  requiredLayout(app, "id:traffic-light-titlebar");
  if (app.layout("id:window-titlebar")) {
    throw new Error("window fallback strip did not disappear when the left dock returned");
  }
}, 20000);

test("closed left dock uses a window title strip", async () => {
  const persisted = {
    tabs: {
      "tab-1": { id: "tab-1", url: "", title: "", kind: "normal", spaceId: "space-1", sleeping: false, scrollY: 0, lastActiveAt: 1, order: 1, favicon: "" },
    },
    spaces: [{ id: "space-1", name: "Main", icon: "🏠", arrangement: null }],
    activeSpaceId: "space-1",
    layout: {
      center: { type: "split", id: 2, axis: "horizontal", children: [{ type: "tabs", id: 1, panels: ["tab:tab-1"], activeIndex: 0 }], sizes: [null] },
      left: { layout: { type: "tabs", id: 3, panels: ["favorites"], activeIndex: 0 }, size: 230, open: false },
    },
  };
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos", storage: v5StorageOf(persisted) });
  await app.wait(1200);
  const bar = requiredLayout(app, "id:window-titlebar");
  const wordmark = requiredLayout(app, "text:kumiko");
  const address = requiredLayout(app, "id:addr");
  if (app.layout("id:traffic-light-titlebar")) {
    throw new Error("left dock strip is visible while the left dock is closed");
  }
  expectInside(wordmark, bar, "wordmark");
  if (address.y < bar.y + bar.height) {
    throw new Error(`center panel overlaps the closed-dock title strip: bar=${JSON.stringify(bar)} address=${JSON.stringify(address)}`);
  }
}, 20000);
