// Capture-scheduling coverage of the sleep-wake thumbnails. The harness
// mounts the real ViewportPanel three times (focused/unfocused/incognito
// groups) and records the exact capture requests through the module's test
// seam, as the find-in-page composition tests do for scan operations. The
// headless webview is a fake, so nothing here proves pixels: what is proven
// is when the shell asks for a capture — debounced after a browser-active
// load, on the activation edge of an already-loaded tab, never for an
// inactive load, a still-loading activation, an incognito tab, an about:
// page finish or a capture whose page restarted loading inside the debounce
// window.
import { test, open, expect, type App } from "nsh/test";

function openHarness() {
  return open("./thumbnails-capture.harness.tsx", {
    width: 1400,
    height: 800,
    platform: "macos",
    clock: {},
  });
}

function capturedIds(app: App): string[] {
  const log = app.texts().find((t) => t.startsWith("caps:"));
  if (!log) return [];
  const body = log.slice("caps:".length);
  return body ? body.split(",") : [];
}

async function runFor(app: App, ms: number) {
  const clock = app.clock;
  if (!clock) throw new Error("the harness opens with a manual clock");
  await clock.runFor(ms);
}

async function loadFinished(app: App, tabId: string, url: string) {
  await app.nativeEvent(`id:webview-${tabId}`, "navigationStateChange", { url, loading: false });
  await app.nativeEvent(`id:webview-${tabId}`, "load", { url, loading: false });
}

test("a browser-active tab's finished load captures once, after the debounce", async () => {
  const app = await openHarness();
  await app.waitFor("id:webview-t1");
  await loadFinished(app, "t1", "https://a.example");
  // the debounce window has not elapsed: nothing may fire early
  await runFor(app, 600);
  expect(capturedIds(app)).toEqual([]);
  await runFor(app, 150);
  expect(capturedIds(app)).toEqual(["t1"]);
}, 20000);

test("an unfocused group's finished load never schedules a capture", async () => {
  const app = await openHarness();
  await app.waitFor("id:webview-t2");
  await loadFinished(app, "t2", "https://b.example");
  await runFor(app, 1000);
  expect(capturedIds(app)).toEqual([]);
}, 20000);

test("focusing a group whose tab is already loaded captures on the activation edge", async () => {
  const app = await openHarness();
  await app.waitFor("id:webview-t2");
  await loadFinished(app, "t2", "https://b.example");
  await runFor(app, 1000);
  expect(capturedIds(app)).toEqual([]);
  await app.press("id:focus-group-11");
  await runFor(app, 600);
  expect(capturedIds(app)).toEqual([]);
  await runFor(app, 150);
  expect(capturedIds(app)).toEqual(["t2"]);
}, 20000);

test("focusing a group whose tab is still loading captures nothing", async () => {
  const app = await openHarness();
  await app.waitFor("id:webview-t2");
  await app.nativeEvent("id:webview-t2", "navigationStateChange", { url: "https://b.example", loading: true });
  await app.press("id:focus-group-11");
  await runFor(app, 1000);
  expect(capturedIds(app)).toEqual([]);
}, 20000);

test("an incognito tab never produces a capture request even when browser-active", async () => {
  const app = await openHarness();
  await app.waitFor("id:webview-inc1");
  await app.press("id:focus-group-12");
  await loadFinished(app, "inc1", "https://inc.example");
  await runFor(app, 1000);
  expect(capturedIds(app)).toEqual([]);
}, 20000);

test("a repeated load inside the debounce window coalesces into one capture", async () => {
  const app = await openHarness();
  await app.waitFor("id:webview-t1");
  await loadFinished(app, "t1", "https://a.example");
  await runFor(app, 400);
  await app.nativeEvent("id:webview-t1", "load", { url: "https://a.example/2", loading: false });
  // the retrigger restarted the clock: at 800ms past the first load the
  // original timer would have fired, the coalesced one has not
  await runFor(app, 400);
  expect(capturedIds(app)).toEqual([]);
  await runFor(app, 350);
  expect(capturedIds(app)).toEqual(["t1"]);
}, 20000);

test("a navigation restarting inside the debounce window suppresses the stale capture", async () => {
  const app = await openHarness();
  await app.waitFor("id:webview-t1");
  await loadFinished(app, "t1", "https://a.example");
  await runFor(app, 400);
  // the restart puts the original fire time inside the new load: without the
  // fire-time settled gate a transitional page would capture over the last
  // genuine one here
  await app.nativeEvent("id:webview-t1", "navigationStateChange", {
    url: "https://a.example/next",
    loading: true,
  });
  await runFor(app, 350);
  expect(capturedIds(app)).toEqual([]);
  // suppression defers rather than loses: the restarted navigation's own
  // finish earns the capture of the settled page
  await loadFinished(app, "t1", "https://a.example/next");
  await runFor(app, 700);
  expect(capturedIds(app)).toEqual(["t1"]);
}, 20000);

test("an about page's finished load never captures over the last genuine page", async () => {
  const app = await openHarness();
  await app.waitFor("id:webview-t1");
  await loadFinished(app, "t1", "about:blank");
  await runFor(app, 1000);
  expect(capturedIds(app)).toEqual([]);
}, 20000);
