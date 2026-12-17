import { test, open, expect } from "nsh/test";
import { v5StorageOf } from "./test-persistence-seed";

const seed = {
  tabs: {
    t1: {
      id: "t1",
      url: "https://a.example",
      title: "Alpha",
      kind: "normal",
      spaceId: "s1",
      sleeping: false,
      scrollY: 0,
      lastActiveAt: 1,
      order: 1,
      favicon: "",
    },
  },
  spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
  activeSpaceId: "s1",
  layout: {
    center: {
      type: "split",
      id: 1,
      axis: "horizontal",
      children: [{ type: "tabs", id: 2, panels: ["tab:t1"], activeIndex: 0 }],
      sizes: [null],
    },
  },
};

function openSeededApp() {
  return open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    storage: v5StorageOf(seed),
  });
}

test("find in page keeps an open query on repeat invocation and resets on reopen", async () => {
  const app = await openSeededApp();
  await app.wait(1200);

  await app.keyboard.press("mod+f");
  await app.waitFor("id:find-in-page-input");
  await app.type("Find in page", "alpha");
  expect(app.value("id:find-in-page-input")).toBe("alpha");
  await app.waitUntil(() => app.shows("text:0/0"));
  await app.nativeEvent("id:webview-t1", "message", {
    data: JSON.stringify({ type: "findcount", count: 3, pos: 2 }),
  });
  await app.waitUntil(() => app.shows("text:2/3"));

  await app.keyboard.press("mod+f");
  expect(app.value("id:find-in-page-input")).toBe("alpha");
  expect(app.shows("text:2/3")).toBe(true);
  await app.type("id:find-in-page-input", "b");
  expect(app.value("id:find-in-page-input")).toBe("alphab");

  await app.keyboard.press("escape");
  await app.waitFor("id:find-in-page-input", { state: "gone" });
  await app.keyboard.press("mod+f");
  await app.waitFor("id:find-in-page-input");
  expect(app.value("id:find-in-page-input")).toBe("");
  expect(app.shows("text:2/3")).toBe(false);
  expect(app.shows("text:0/0")).toBe(false);

  await app.type("id:find-in-page-input", "gamma");
  expect(app.value("id:find-in-page-input")).toBe("gamma");
  await app.waitUntil(() => app.shows("text:0/0"));
}, 30000);
