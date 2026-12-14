import { test, open, expect } from "nsh/test";

test("Window.open with an already-open id keeps one window and focuses it", async () => {
  const app = await open("./window-open-probe.app.tsx", {
    width: 800,
    height: 600,
    platform: "macos",
  });
  await app.waitUntil(() => app.windowIds().includes("other") && app.windowIds().includes("probe"));
  await app.wait(100);
  expect(app.windowIds().filter((id) => id === "probe")).toHaveLength(1);
  expect(app.window("probe").state()?.focused).toBe(true);
  expect(app.window("other").state()?.focused).toBe(false);
}, 10000);
