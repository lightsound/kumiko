// headless state-machine tests of best-effort close protection. the native
// webview is replaced by a fake ref recording probe commands; the store is
// the real one with plain fixture tabs, exactly as the auto-sleep tests do.
import { test, expect } from "nsh/test";
import { tabs } from "./src/state";
import { webRefs } from "./src/webrefs";
import {
  createBrowserWindowModel, ensureMainBrowserWindow, registerBrowserWindow, resetWindowRegistryForTests, tabOwners,
} from "./src/windows";
import {
  requestCloseTab,
  requestCloseTabs,
  closeOthers,
  requestWindowClose,
  handleQuitRequest,
  handleCloseProbeResult,
  invalidateCloseProbe,
  setCloseFlowHooksForTests,
  resetCloseFlowStateForTests,
  closeFlowPendingCount,
} from "./src/closeflow";

const tab = (id: string, spaceId: string, extra: Record<string, unknown> = {}) => ({
  id, url: "https://example.com/" + id, title: id, kind: "normal", spaceId,
  sleeping: false, scrollY: 0, lastActiveAt: 1, order: 1, favicon: "", ...extra,
});

const group = (id: number, panels: string[], activeIndex = 0) => ({ type: "tabs", id, panels, activeIndex });

const layoutWith = (groups: any[]) => ({
  center: { type: "split", id: 1, axis: "horizontal", children: groups, sizes: groups.map(() => null) },
});

type FakeRef = {
  began: number[];
  ended: number[];
};

function fakeRef(tabId: string): FakeRef {
  const record: FakeRef = { began: [], ended: [] };
  webRefs.set(tabId, {
    beginCloseProbe: (token: number) => record.began.push(token),
    endCloseProbe: (token: number) => record.ended.push(token),
  } as any);
  return record;
}

function installTabs(ids: string[], spaceId = "s1") {
  const main = ensureMainBrowserWindow();
  const map: Record<string, unknown> = {};
  for (const id of ids) map[id] = tab(id, spaceId);
  tabs.set(map as any);
  main.activeSpaceId.set(spaceId);
  main.layout.set(layoutWith([group(2, ids.map((id) => "tab:" + id), 0)]) as any);
}

function mainLayout() {
  return ensureMainBrowserWindow().layout();
}

function answerProbe(tabId: string, ref: FakeRef, cancel: boolean) {
  const token = ref.began[ref.began.length - 1];
  handleCloseProbeResult(tabId, {
    token,
    result: { cancel, framesProbed: 1, inaccessibleFrames: 0, errors: 0 },
  });
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function flush(times = 6) {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

function teardown() {
  resetCloseFlowStateForTests();
  resetWindowRegistryForTests();
  webRefs.clear();
  tabs.set({} as any);
}

test("no live ref commits immediately without any probe", () => {
  teardown();
  installTabs(["a"]);
  requestCloseTab("a", "tab-button");
  expect(tabs()["a"]).toBe(undefined);
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("unprotected probe ends the guard exactly once and commits", () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  requestCloseTab("a", "tab-button");
  expect(tabs()["a"]).toBeTruthy();
  expect(ref.began.length).toBe(1);
  answerProbe("a", ref, false);
  expect(ref.ended).toEqual(ref.began);
  expect(tabs()["a"]).toBe(undefined);
  expect(mainLayout()).toBeTruthy();
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("protected probe plus Stay keeps entity and layout, guard ends exactly once", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let confirmed = -1;
  setCloseFlowHooksForTests({ confirm: async (count) => { confirmed = count; return false; } });
  const layoutBefore = JSON.stringify(mainLayout());
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();
  expect(confirmed).toBe(1);
  expect(tabs()["a"]).toBeTruthy();
  expect(JSON.stringify(mainLayout())).toBe(layoutBefore);
  expect(ref.ended).toEqual(ref.began);
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("protected probe plus Leave commits the tab", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  setCloseFlowHooksForTests({ confirm: async () => true });
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();
  expect(tabs()["a"]).toBe(undefined);
  expect(ref.ended).toEqual(ref.began);
  teardown();
});

test("probe timeout fails open toward close", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  setCloseFlowHooksForTests({ timeoutMs: 25, confirm: async () => false });
  requestCloseTab("a", "tab-button");
  expect(tabs()["a"]).toBeTruthy();
  await sleep(70);
  expect(tabs()["a"]).toBe(undefined);
  expect(ref.ended).toEqual(ref.began);
  // a late answer after the timeout must be ignored, not crash or resurrect
  answerProbe("a", ref, true);
  await flush();
  expect(tabs()["a"]).toBe(undefined);
  teardown();
});

test("malformed and error probe events fail open toward close", () => {
  teardown();
  installTabs(["a", "b", "c"]);
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  const refC = fakeRef("c");
  requestCloseTab("a", "tab-button");
  handleCloseProbeResult("a", { token: refA.began[0], junk: true });
  expect(tabs()["a"]).toBe(undefined);
  requestCloseTab("b", "tab-button");
  handleCloseProbeResult("b", { token: refB.began[0], error: "native" });
  expect(tabs()["b"]).toBe(undefined);
  requestCloseTab("c", "tab-button");
  handleCloseProbeResult("c", { token: refC.began[0], error: "unsupported" });
  expect(tabs()["c"]).toBe(undefined);
  teardown();
});

test("a stale token answer is ignored while the real probe decides", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  setCloseFlowHooksForTests({ confirm: async () => false });
  requestCloseTab("a", "tab-button");
  const realToken = ref.began[0];
  handleCloseProbeResult("a", {
    token: realToken + 99,
    result: { cancel: false, framesProbed: 1, inaccessibleFrames: 0, errors: 0 },
  });
  // the wrong-token answer must not close the tab; the real answer still does
  expect(tabs()["a"]).toBeTruthy();
  answerProbe("a", ref, false);
  expect(tabs()["a"]).toBe(undefined);
  teardown();
});

test("repeated close requests coalesce into one probe and one confirmation", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let confirms = 0;
  setCloseFlowHooksForTests({ confirm: async () => { confirms += 1; return false; } });
  requestCloseTab("a", "tab-button");
  requestCloseTab("a", "keyboard");
  requestCloseTab("a", "context-menu");
  expect(ref.began.length).toBe(1);
  answerProbe("a", ref, true);
  await flush();
  expect(confirms).toBe(1);
  expect(ref.ended).toEqual(ref.began);
  expect(tabs()["a"]).toBeTruthy();
  teardown();
});

test("close others closes unprotected independently and confirms protected in aggregate", async () => {
  teardown();
  installTabs(["keep", "x", "y", "z"]);
  const refX = fakeRef("x");
  const refY = fakeRef("y");
  const refZ = fakeRef("z");
  const counts: number[] = [];
  setCloseFlowHooksForTests({ confirm: async (count) => { counts.push(count); return true; } });
  closeOthers(new Set(["keep"]), "close-others", "s1");
  // x unprotected, y and z protected
  answerProbe("x", refX, false);
  expect(tabs()["x"]).toBe(undefined); // closed before any confirmation
  answerProbe("y", refY, true);
  answerProbe("z", refZ, true);
  await flush();
  expect(counts).toEqual([2]); // one aggregate confirmation for both
  expect(tabs()["y"]).toBe(undefined);
  expect(tabs()["z"]).toBe(undefined);
  expect(tabs()["keep"]).toBeTruthy();
  teardown();
});

test("close others with Stay keeps protected tabs and never resurrects closed ones", async () => {
  teardown();
  installTabs(["keep", "x", "y"]);
  const refX = fakeRef("x");
  const refY = fakeRef("y");
  setCloseFlowHooksForTests({ confirm: async () => false });
  closeOthers(new Set(["keep"]), "close-others", "s1");
  answerProbe("x", refX, false);
  expect(tabs()["x"]).toBe(undefined);
  answerProbe("y", refY, true);
  await flush();
  expect(tabs()["y"]).toBeTruthy(); // protected tab survives on Stay
  expect(tabs()["x"]).toBe(undefined); // closed tab is not resurrected
  expect(refX.ended).toEqual(refX.began);
  expect(refY.ended).toEqual(refY.began);
  teardown();
});

test("navigation, error and unmount invalidation fail toward close", () => {
  teardown();
  installTabs(["a", "b", "c"]);
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  const refC = fakeRef("c");
  requestCloseTab("a", "tab-button");
  invalidateCloseProbe("a", "navigation");
  expect(tabs()["a"]).toBe(undefined);
  expect(refA.ended).toEqual(refA.began);
  requestCloseTab("b", "tab-button");
  invalidateCloseProbe("b", "error");
  expect(tabs()["b"]).toBe(undefined);
  expect(refB.ended).toEqual(refB.began);
  requestCloseTab("c", "tab-button");
  invalidateCloseProbe("c", "unmounted");
  expect(tabs()["c"]).toBe(undefined);
  expect(refC.ended).toEqual(refC.began);
  teardown();
});

test("a sleeping tab is never probed: close commits immediately", () => {
  teardown();
  installTabs(["a"]);
  const t = tabs()["a"] as any;
  tabs.set({ ...tabs(), a: { ...t, sleeping: true } } as any);
  ensureMainBrowserWindow().layout.set(layoutWith([group(2, [], 0)]) as any);
  // even if a stale ref existed, the close path for a sleeping tab has no live
  // webview by construction; drop it as the viewport would have
  webRefs.delete("a");
  requestCloseTab("a", "tab-button");
  expect(tabs()["a"]).toBe(undefined);
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("incognito tabs get the same in-memory protection and nothing persists", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), a: { ...(tabs()["a"] as any), incognito: true } } as any);
  const ref = fakeRef("a");
  let confirmed = -1;
  setCloseFlowHooksForTests({ confirm: async (count) => { confirmed = count; return false; } });
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();
  expect(confirmed).toBe(1);
  expect(tabs()["a"]).toBeTruthy(); // Stay works identically for incognito
  // the flow keeps no records: no storage keys, no entity mutation, no stack entry
  expect((tabs()["a"] as any).incognito).toBe(true);
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("window close probes every awake live document hosted by that window", async () => {
  teardown();
  installTabs(["a", "b"]);
  tabs.set({
    ...tabs(),
    pin: tab("pin", "s1", { kind: "pinned" }),
    asleep: tab("asleep", "s1", { sleeping: true }),
  } as any);
  ensureMainBrowserWindow().layout.set(layoutWith([group(2, ["tab:a", "tab:b", "tab:pin"], 0)]) as any);
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  const refPin = fakeRef("pin");
  // sleeping tab has no live ref by construction
  let closes = 0;
  const confirmCounts: number[] = [];
  setCloseFlowHooksForTests({ confirm: async (count) => { confirmCounts.push(count); return true; } });
  requestWindowClose("main", () => { closes += 1; });
  expect(refA.began.length).toBe(1);
  expect(refB.began.length).toBe(1);
  expect(refPin.began.length).toBe(1); // pinned documents die with the window too
  answerProbe("a", refA, false);
  answerProbe("b", refB, true);
  answerProbe("pin", refPin, false);
  await flush();
  expect(closes).toBe(1);
  expect(confirmCounts).toEqual([1]);
  // window close does not commit individual entities; the window dying does that
  expect(tabs()["b"]).toBeTruthy();
  teardown();
});

test("window close does not probe documents hosted by another window", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), b: tab("b", "s1") } as any);
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.activeSpaceId.set("s1");
  win2.layout.set(layoutWith([group(9, ["tab:b"], 0)]) as any);
  tabOwners.set({ a: "main", b: "win2" });
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  let closes = 0;
  requestWindowClose("win2", () => { closes += 1; });
  expect(refA.began.length).toBe(0);
  expect(refB.began.length).toBe(1);
  answerProbe("b", refB, false);
  await flush();
  expect(closes).toBe(1);
  expect(tabs()["a"]).toBeTruthy();
  expect(tabs()["b"]).toBeTruthy();
  teardown();
});

test("independent window closes probe in parallel without merging", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), b: tab("b", "s1") } as any);
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.layout.set(layoutWith([group(9, ["tab:b"], 0)]) as any);
  tabOwners.set({ a: "main", b: "win2" });
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  let mainCloses = 0;
  let win2Closes = 0;
  requestWindowClose("main", () => { mainCloses += 1; });
  requestWindowClose("win2", () => { win2Closes += 1; });
  expect(refA.began.length).toBe(1);
  expect(refB.began.length).toBe(1);
  answerProbe("a", refA, false);
  answerProbe("b", refB, false);
  await flush();
  expect(mainCloses).toBe(1);
  expect(win2Closes).toBe(1);
  teardown();
});

test("overlapping window closes re-probe one shared survivor one at a time", async () => {
  teardown();
  installTabs(["a"]);
  tabOwners.set({ a: "main" });
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.layout.set(layoutWith([group(9, ["tab:a"], 0)]) as any);
  const ref = fakeRef("a");
  const decisions: ((leave: boolean) => void)[] = [];
  setCloseFlowHooksForTests({
    confirm: () => new Promise<boolean>((resolve) => { decisions.push(resolve); }),
  });
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();
  expect(decisions.length).toBe(1);

  let mainCloses = 0;
  let win2Closes = 0;
  requestWindowClose("main", () => { mainCloses += 1; });
  requestWindowClose("win2", () => { win2Closes += 1; });
  expect(ref.began.length).toBe(1);

  decisions[0](false);
  await flush();
  expect(ref.began.length).toBe(2);
  answerProbe("a", ref, false);
  await flush();
  expect(ref.began.length).toBe(3);
  answerProbe("a", ref, false);
  await flush();
  expect(mainCloses).toBe(1);
  expect(win2Closes).toBe(1);
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("quit requested during a window close starts after that close settles", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), b: tab("b", "s1") } as any);
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.layout.set(layoutWith([group(9, ["tab:b"], 0)]) as any);
  tabOwners.set({ a: "main", b: "win2" });
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  let closes = 0;
  let quits = 0;
  let cancels = 0;
  requestWindowClose("main", () => { closes += 1; });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  expect(refA.began.length).toBe(1);
  expect(refB.began.length).toBe(0);
  answerProbe("a", refA, false);
  await flush();
  expect(closes).toBe(1);
  expect(refA.began.length).toBe(2);
  expect(refB.began.length).toBe(1);
  answerProbe("a", refA, false);
  answerProbe("b", refB, false);
  await flush();
  expect(quits).toBe(1);
  expect(cancels).toBe(0);
  teardown();
});

test("quit still probes awake documents across every window", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), b: tab("b", "s1") } as any);
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.layout.set(layoutWith([group(9, ["tab:b"], 0)]) as any);
  tabOwners.set({ a: "main", b: "win2" });
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  let quits = 0;
  handleQuitRequest(() => { quits += 1; }, () => {});
  expect(refA.began.length).toBe(1);
  expect(refB.began.length).toBe(1);
  answerProbe("a", refA, false);
  answerProbe("b", refB, false);
  await flush();
  expect(quits).toBe(1);
  teardown();
});

test("window close re-probes a protected tab that survived an overlapping tab close", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  const decisions: ((leave: boolean) => void)[] = [];
  setCloseFlowHooksForTests({
    confirm: () => new Promise<boolean>((resolve) => { decisions.push(resolve); }),
  });
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();
  expect(decisions.length).toBe(1);

  let closes = 0;
  requestWindowClose("main", () => { closes += 1; });
  expect(ref.began.length).toBe(1);
  decisions[0](false);
  await flush();

  expect(tabs()["a"]).toBeTruthy();
  expect(ref.began.length).toBe(2);
  answerProbe("a", ref, true);
  await flush();
  expect(decisions.length).toBe(2);
  decisions[1](false);
  await flush();
  expect(closes).toBe(0);
  expect(tabs()["a"]).toBeTruthy();
  expect(ref.ended).toEqual(ref.began);
  teardown();
});

test("window close does not re-probe a tab closed by its overlapping tab close", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  const decisions: ((leave: boolean) => void)[] = [];
  setCloseFlowHooksForTests({
    confirm: () => new Promise<boolean>((resolve) => { decisions.push(resolve); }),
  });
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();

  let closes = 0;
  requestWindowClose("main", () => { closes += 1; });
  decisions[0](true);
  await flush();

  expect(tabs()["a"]).toBeUndefined();
  expect(ref.began.length).toBe(1);
  expect(closes).toBe(1);
  teardown();
});

test("window close with one protected tab and Stay leaves the window open", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let closes = 0;
  setCloseFlowHooksForTests({ confirm: async () => false });
  requestWindowClose("main", () => { closes += 1; });
  answerProbe("a", ref, true);
  await flush();
  expect(closes).toBe(0);
  expect(ref.ended).toEqual(ref.began);
  // and a later close request starts fresh rather than staying wedged
  requestWindowClose("main", () => { closes += 1; });
  expect(ref.began.length).toBe(2);
  answerProbe("a", ref, false);
  await flush();
  expect(closes).toBe(1);
  teardown();
});

test("quit probes awake documents, then quits or cancels exactly once", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let quits = 0;
  let cancels = 0;
  setCloseFlowHooksForTests({ confirm: async () => false });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  answerProbe("a", ref, true);
  await flush();
  expect(quits).toBe(0);
  expect(cancels).toBe(1);
  // a second quit request after cancel works again, approves this time
  setCloseFlowHooksForTests({ confirm: async () => true });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  answerProbe("a", ref, true);
  await flush();
  expect(quits).toBe(1);
  expect(cancels).toBe(1);
  teardown();
});

test("repeated window close requests coalesce while a decision is pending", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let closes = 0;
  setCloseFlowHooksForTests({ confirm: async () => true });
  requestWindowClose("main", () => { closes += 1; });
  requestWindowClose("main", () => { closes += 1; });
  expect(ref.began.length).toBe(1); // exactly one probe despite two requests
  answerProbe("a", ref, false);
  await flush();
  expect(closes).toBe(1); // only the first request's action runs
  teardown();
});

test("window close with no live documents closes immediately", () => {
  teardown();
  installTabs([]);
  tabs.set({ asleep: tab("asleep", "s1", { sleeping: true }) } as any);
  let closes = 0;
  requestWindowClose("main", () => { closes += 1; });
  expect(closes).toBe(1);
  teardown();
});

test("a tab closed while its batch confirmation is up is not resurrected", async () => {
  teardown();
  installTabs(["a", "b"]);
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  const releaseBox: { release?: (leave: boolean) => void } = {};
  setCloseFlowHooksForTests({
    confirm: () => new Promise<boolean>((resolve) => { releaseBox.release = resolve; }),
  });
  requestCloseTabs(["a", "b"], "close-others");
  answerProbe("a", refA, true);
  answerProbe("b", refB, true);
  await flush();
  // while the dialog waits, a is invalidated (its process crashed, say)
  invalidateCloseProbe("a", "error");
  expect(tabs()["a"]).toBe(undefined);
  releaseBox.release?.(false); // user picks Stay
  await flush();
  expect(tabs()["a"]).toBe(undefined); // never resurrected
  expect(tabs()["b"]).toBeTruthy();
  expect(refB.ended).toEqual(refB.began);
  teardown();
});

test("pinned and favorite tabs are never closed by the single-close path", () => {
  teardown();
  installTabs([]);
  tabs.set({
    pin: tab("pin", "s1", { kind: "pinned" }),
    fav: tab("fav", "s1", { kind: "favorite" }),
  } as any);
  fakeRef("pin");
  fakeRef("fav");
  requestCloseTab("pin", "tab-button");
  requestCloseTab("fav", "tab-button");
  expect(tabs()["pin"]).toBeTruthy();
  expect(tabs()["fav"]).toBeTruthy();
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});
