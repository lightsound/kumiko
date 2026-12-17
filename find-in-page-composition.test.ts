// Scheduling coverage of the find-in-page input's composition handling. The
// harness mounts the real ViewportPanel and records the exact find operations
// through the viewport's test seam. Headless app.compose drives composition
// events only: marked text never reaches onChange there, so the committed
// query contents of a real macOS IME are outside what these tests can prove
// (see docs/agent/nsh-webkit-platform.md); what is proven here is the
// debounce/cancellation scheduling and the composing-flag lifecycle.
import { test, open, expect, type App } from "nsh/test";

function openHarness() {
  return open("./find-in-page-composition.harness.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    clock: {},
  });
}

function findExecOps(app: App): string[] {
  const log = app.texts().find((t) => t.startsWith("ops:"));
  if (!log) return [];
  return log.slice("ops:".length).split("\n").filter(Boolean);
}

function runOps(app: App): string[] {
  return findExecOps(app).filter((op) => op.startsWith("run("));
}

async function runFor(app: App, ms: number) {
  const clock = app.clock;
  if (!clock) throw new Error("the harness opens with a manual clock");
  await clock.runFor(ms);
}

test("ordinary typing debounces into exactly one scan", async () => {
  const app = await openHarness();
  await app.waitFor("id:find-in-page-input");
  await app.type("id:find-in-page-input", "alpha");
  expect(runOps(app)).toEqual([]);
  await runFor(app, 200);
  expect(runOps(app)).toEqual(['run("alpha")']);
}, 20000);

test("composition start cancels the pending scan and composition end scans exactly once", async () => {
  const app = await openHarness();
  await app.waitFor("id:find-in-page-input");
  await app.type("id:find-in-page-input", "alpha");
  await app.compose("id:find-in-page-input", "かな");
  // well past the debounce: the pending scan of the pre-composition query
  // must not fire mid-composition
  await runFor(app, 500);
  expect(runOps(app)).toEqual([]);
  // headless ends the composition with nothing committed, so the query is
  // still the pre-composition text here; on macOS it would hold the commit
  await app.compose("id:find-in-page-input", "");
  expect(runOps(app)).toEqual(['run("alpha")']);
  // the end scan is immediate, not a debounce trailing it
  await runFor(app, 400);
  expect(runOps(app)).toEqual(['run("alpha")']);
}, 20000);

test("ordinary typing after a composition still debounces", async () => {
  const app = await openHarness();
  await app.waitFor("id:find-in-page-input");
  await app.type("id:find-in-page-input", "alpha");
  await app.compose("id:find-in-page-input", "かな");
  await app.compose("id:find-in-page-input", "");
  expect(runOps(app)).toEqual(['run("alpha")']);
  await app.type("id:find-in-page-input", "x");
  expect(runOps(app)).toEqual(['run("alpha")']);
  await runFor(app, 200);
  expect(runOps(app)).toEqual(['run("alpha")', 'run("alphax")']);
}, 20000);

test("closing the bar mid-composition does not stick the composing flag", async () => {
  const app = await openHarness();
  await app.waitFor("id:find-in-page-input");
  await app.type("id:find-in-page-input", "a");
  await app.compose("id:find-in-page-input", "か");
  // nothing may scan while the composition is open, however the close ends it
  expect(runOps(app)).toEqual([]);
  await app.press("label:✕");
  await app.waitFor("id:find-in-page-input", { state: "gone" });
  await app.press("id:harness-reopen-find");
  await app.waitFor("id:find-in-page-input");
  await app.type("id:find-in-page-input", "b");
  await runFor(app, 200);
  const ops = runOps(app);
  if (ops.length === 2) {
    // real macOS: the press commits the marked text as the focus leaves, the
    // composition end scans it exactly once, and only then the close clears
    expect(ops).toEqual(['run("aか")', 'run("b")']);
  } else {
    // headless: the press never ends the composition, so the input unmounts
    // without an end event, as the stuck-flag edge requires
    expect(ops).toEqual(['run("b")']);
  }
}, 20000);
