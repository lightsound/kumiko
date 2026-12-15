import { test, open, expect } from "nsh/test";
import {
  SAVE_KEY_V5, migratePersistedV4, normalizePersistedV5, sessionSnapshot,
  type PersistedV4, type PersistedV5,
} from "./src/persist";

const SAVE_KEY_V4 = "kumiko-state-v4";

const ent = (id: string, extra: Record<string, unknown> = {}): any => ({
  id, url: `https://${id}.example`, title: id.toUpperCase(), kind: "normal", spaceId: "s1", sleeping: false,
  scrollY: 0, lastActiveAt: 1, order: 1, favicon: "", ...extra,
});

const space = (id: string) => ({
  id, name: id === "s1" ? "Main" : id, icon: "🏠",
});

const v4Space = (id: string, arrangement: string[][] | null = null) => ({
  ...space(id), arrangement,
});

const persistedSpace = (id: string) => ({ id, name: id === "s1" ? "Main" : id, icon: "🏠" });
const group = (id: number, panels: string[], activeIndex = 0) => ({ type: "tabs", id, panels, activeIndex });
const layoutWith = (groups: any[]) => ({
  center: { type: "split", id: 1, axis: "horizontal", children: groups, sizes: groups.map(() => null) },
}) as any;

function fixtureLayout(keys: string[]) {
  return {
    center: { type: "split", id: 1, axis: "horizontal", children: [group(2, keys)], sizes: [null] },
    left: {
      layout: { type: "split", id: 4, axis: "vertical", children: [group(6, ["favorites"]), group(8, ["tabs"])], sizes: [null, null] },
      size: 230,
      open: true,
    },
  } as any;
}

function v4Fixture(entries: any[]) {
  const keys = entries.filter((t) => !t.sleeping).map((t) => `tab:${t.id}`);
  return {
    tabs: Object.fromEntries(entries.map((t) => [t.id, t])),
    spaces: [v4Space("s1")],
    activeSpaceId: "s1",
    layout: fixtureLayout(keys),
  };
}

function v5Fixture(entries: any[]) {
  const keys = entries.filter((t) => !t.sleeping).map((t) => `tab:${t.id}`);
  return {
    tabs: Object.fromEntries(entries.map((t) => [t.id, t])),
    spaces: [persistedSpace("s1")],
    windows: [{
      id: "main",
      activeSpaceId: "s1",
      layout: fixtureLayout(keys),
      arrangementsBySpace: {},
    }],
    tabOwners: Object.fromEntries(keys.map((key) => [key.slice(4), "main"])),
  };
}

test("v4 migration moves arrangements and settings into one owned main window", () => {
  const s1Arrangement = [["tab:t1", "tab:t2"]];
  const s2Arrangement = [["tab:other-space"]];
  const liveLayout = {
    ...layoutWith([group(2, ["tab:t1", "tab:t2"], 1)]),
    left: { layout: group(9, ["tab:t3", "favorites"], 0), size: 100, open: true },
  } as any;
  const migrated = migratePersistedV4({
    tabs: {
      t1: ent("t1", { order: 1 }),
      t2: ent("t2", { order: 2 }),
      t3: ent("t3", { order: 3 }),
      sleeping: ent("sleeping", { sleeping: true, order: 4 }),
      unrepresented: ent("unrepresented", { order: 5 }),
    },
    spaces: [v4Space("s1", s1Arrangement), v4Space("s2", s2Arrangement), v4Space("s3")],
    activeSpaceId: "s1",
    layout: liveLayout,
    searchEngine: "bing",
    contentBlocking: false,
  });

  expect(migrated).not.toBeNull();
  if (!migrated) return;
  expect(migrated.spaces).toEqual([
    { id: "s1", name: "Main", icon: "🏠" },
    { id: "s2", name: "s2", icon: "🏠" },
    { id: "s3", name: "s3", icon: "🏠" },
  ]);
  expect(migrated.windows).toHaveLength(1);
  expect(migrated.windows[0].id).toBe("main");
  expect(migrated.windows[0].activeSpaceId).toBe("s1");
  expect(migrated.windows[0].arrangementsBySpace).toEqual({ s1: s1Arrangement, s2: s2Arrangement });
  expect(migrated.windows[0].layout).toEqual(liveLayout);
  expect(migrated.tabOwners).toEqual({ t1: "main", t2: "main", t3: "main" });
  expect(migrated.searchEngine).toBe("bing");
  expect(migrated.contentBlocking).toBe(false);
});

test("v4 migration strips private tabs and never scans sleeping or missing panels into owners", () => {
  const liveLayout = layoutWith([group(2, ["tab:t1", "tab:p1", "tab:sleeping", "tab:missing"])]);
  const migrated = migratePersistedV4({
    tabs: {
      t1: ent("t1"),
      p1: ent("p1", { incognito: true }),
      sleeping: ent("sleeping", { sleeping: true }),
    },
    spaces: [v4Space("s1", [["tab:t1", "tab:p1"], ["tab:p1"]])],
    activeSpaceId: "s1",
    layout: liveLayout,
  });

  expect(migrated).not.toBeNull();
  if (!migrated) return;
  expect(Object.keys(migrated.tabs)).toEqual(["t1", "sleeping"]);
  expect(migrated.tabOwners).toEqual({ t1: "main" });
  expect((migrated.windows[0].layout as any).center.children[0].panels).toEqual(["tab:t1"]);
  expect(migrated.windows[0].arrangementsBySpace).toEqual({ s1: [["tab:t1"]] });
  const serialized = JSON.stringify(migrated);
  expect(serialized.includes("tab:p1")).toBe(false);
  expect(serialized.includes("https://p1.example")).toBe(false);
  expect((liveLayout as any).center.children[0].panels).toEqual(["tab:t1", "tab:p1", "tab:sleeping", "tab:missing"]);
});

test("v5 normalization synthesizes a main window when windows are missing or empty", () => {
  for (const windows of [undefined, []]) {
    const normalized = normalizePersistedV5({
      tabs: {},
      spaces: [persistedSpace("s1")],
      windows,
      tabOwners: {},
    });
    expect(normalized).not.toBeNull();
    expect(normalized?.windows).toEqual([{ id: "main", activeSpaceId: "s1", layout: null, arrangementsBySpace: {} }]);
  }
});

test("v5 normalization keeps the first duplicate window id and repairs dangling active spaces", () => {
  const first = layoutWith([group(2, ["tab:t1"])]);
  const second = layoutWith([group(3, [])]);
  const normalized = normalizePersistedV5({
    tabs: { t1: ent("t1") },
    spaces: [persistedSpace("s1"), persistedSpace("s2")],
    windows: [
      { id: "main", activeSpaceId: "gone", layout: first, arrangementsBySpace: { s1: [["tab:t1"]] } },
      { id: "main", activeSpaceId: "s2", layout: second, arrangementsBySpace: { s2: [["tab:t1"]] } },
    ],
    tabOwners: {},
  });

  expect(normalized?.windows).toHaveLength(1);
  expect(normalized?.windows[0].activeSpaceId).toBe("s1");
  expect(normalized?.windows[0].layout).toEqual(first);
  expect(normalized?.windows[0].arrangementsBySpace).toEqual({ s1: [["tab:t1"]] });
});

test("v5 normalization removes dangling owner references", () => {
  const normalized = normalizePersistedV5({
    tabs: { t1: ent("t1") },
    spaces: [persistedSpace("s1")],
    windows: [{ id: "main", activeSpaceId: "s1", layout: null, arrangementsBySpace: {} }],
    tabOwners: { t1: "missing-window", missing: "main" },
  });
  expect(normalized?.tabOwners).toEqual({});
});

test("v5 normalization resolves duplicate browser panels owner-first then window-order", () => {
  const main = layoutWith([group(2, ["tab:t1", "tab:t2"])]);
  const win2 = layoutWith([group(3, ["tab:t1", "tab:t2"])]);
  const win3 = layoutWith([group(4, [])]);
  const normalized = normalizePersistedV5({
    tabs: { t1: ent("t1"), t2: ent("t2") },
    spaces: [persistedSpace("s1")],
    windows: [
      { id: "main", activeSpaceId: "s1", layout: main, arrangementsBySpace: {} },
      { id: "win2", activeSpaceId: "s1", layout: win2, arrangementsBySpace: {} },
      { id: "win3", activeSpaceId: "s1", layout: win3, arrangementsBySpace: {} },
    ],
    tabOwners: { t1: "win2", t2: "win3" },
  });

  expect((normalized?.windows[0].layout as any).center.children[0].panels).toEqual(["tab:t2"]);
  expect((normalized?.windows[1].layout as any).center.children[0].panels).toEqual(["tab:t1"]);
  expect((normalized?.windows[2].layout as any).center.children[0].panels).toEqual([]);
  expect(normalized?.tabOwners.t1).toBe("win2");
  expect(normalized?.tabOwners.t2).toBe("main");
});

test("v5 normalization removes missing and sleeping browser panels and their owners", () => {
  const normalized = normalizePersistedV5({
    tabs: { awake: ent("awake"), sleeping: ent("sleeping", { sleeping: true }) },
    spaces: [persistedSpace("s1")],
    windows: [{ id: "main", activeSpaceId: "s1", layout: layoutWith([group(2, ["tab:awake", "tab:sleeping", "tab:missing"])]), arrangementsBySpace: {} }],
    tabOwners: { awake: "main", sleeping: "main", missing: "main" },
  });

  expect((normalized?.windows[0].layout as any).center.children[0].panels).toEqual(["tab:awake"]);
  expect(normalized?.tabOwners).toEqual({ awake: "main" });
});

test("v5 normalization removes a browser panel hosted outside its owner window", () => {
  const normalized = normalizePersistedV5({
    tabs: { t1: ent("t1") },
    spaces: [persistedSpace("s1")],
    windows: [
      { id: "main", activeSpaceId: "s1", layout: layoutWith([group(2, [])]), arrangementsBySpace: {} },
      { id: "win2", activeSpaceId: "s1", layout: layoutWith([group(3, ["tab:t1"])]), arrangementsBySpace: {} },
    ],
    tabOwners: { t1: "main" },
  });

  expect((normalized?.windows[1].layout as any).center.children[0].panels).toEqual([]);
  expect(normalized?.tabOwners).toEqual({ t1: "main" });
});

test("v5 normalization scrubs incognito ids from entities, owners, layouts and arrangements", () => {
  const normalized = normalizePersistedV5({
    tabs: { n1: ent("n1"), p1: ent("p1", { incognito: true }) },
    spaces: [persistedSpace("s1")],
    windows: [{
      id: "main",
      activeSpaceId: "s1",
      layout: layoutWith([group(2, ["tab:n1", "tab:p1"])]),
      arrangementsBySpace: { s1: [["tab:n1", "tab:p1"], ["tab:p1"]] },
    }],
    tabOwners: { n1: "main", p1: "main" },
  });

  expect(Object.keys(normalized?.tabs ?? {})).toEqual(["n1"]);
  expect(normalized?.tabOwners).toEqual({ n1: "main" });
  expect((normalized?.windows[0].layout as any).center.children[0].panels).toEqual(["tab:n1"]);
  expect(normalized?.windows[0].arrangementsBySpace).toEqual({ s1: [["tab:n1"]] });
  const serialized = JSON.stringify(normalized);
  expect(serialized.includes("tab:p1")).toBe(false);
  expect(serialized.includes("https://p1.example")).toBe(false);
});

test("sessionSnapshot scrubs incognito ids in every window layout and arrangement map", () => {
  const normal = ent("n1");
  const privateTab = ent("p1", { incognito: true });
  const snapshot = sessionSnapshot(
    { n1: normal, p1: privateTab },
    [space("s1")],
    [
      {
        id: "main",
        activeSpaceId: "s1",
        layout: layoutWith([group(2, ["tab:n1", "tab:p1"])]),
        arrangementsBySpace: { s1: [["tab:n1", "tab:p1"]] },
      },
      {
        id: "win2",
        activeSpaceId: "s1",
        layout: layoutWith([group(3, ["tab:p1"])]),
        arrangementsBySpace: { s1: [["tab:p1"]] },
      },
    ],
    { n1: "main", p1: "win2" },
    "google",
  );

  expect(snapshot.tabOwners).toEqual({ n1: "main" });
  expect((snapshot.windows[0].layout as any).center.children[0].panels).toEqual(["tab:n1"]);
  expect(snapshot.windows[0].arrangementsBySpace).toEqual({ s1: [["tab:n1"]] });
  expect((snapshot.windows[1].layout as any).center.children[0].panels).toEqual([]);
  expect(snapshot.windows[1].arrangementsBySpace).toEqual({});
  expect(JSON.stringify(snapshot).includes("tab:p1")).toBe(false);
});

test("a valid one-window v5 snapshot round-trips byte-for-byte through normalization", () => {
  const entries = [ent("t1", { order: 1 }), ent("t2", { order: 2 })];
  const allTabs = Object.fromEntries(entries.map((t) => [t.id, t]));
  const arrangement = [["tab:t1"], ["tab:t2"]];
  const runtimeSpaces = [space("s1"), space("s2")];
  const liveLayout = layoutWith([group(2, ["tab:t1"], 0), group(3, ["tab:t2"], 0)]);
  const snapshot = sessionSnapshot(
    allTabs,
    runtimeSpaces,
    [{ id: "main", activeSpaceId: "s1", layout: liveLayout, arrangementsBySpace: { s1: arrangement } }],
    { t1: "main", t2: "main" },
    "duckduckgo",
    false,
  );

  const normalized = normalizePersistedV5(snapshot);
  expect(JSON.stringify(normalized)).toBe(JSON.stringify(snapshot));
});

test("a saved valid one-window v5 session round-trips exactly apart from the activation tick", async () => {
  const entries = [
    ent("t1", { title: "Round Alpha", order: 1, lastActiveAt: 10 }),
    ent("t2", { title: "Round Beta", order: 2, lastActiveAt: 20 }),
    ent("sleeping", { title: "Sleeping", order: 3, sleeping: true, spaceId: "s2" }),
  ];
  const allTabs = Object.fromEntries(entries.map((t) => [t.id, t]));
  const s1Arrangement = [["tab:t1", "tab:t2"]];
  const s2Arrangement = [["tab:sleeping"]];
  const snapshot = sessionSnapshot(
    allTabs,
    [space("s1"), space("s2")],
    [{
      id: "main",
      activeSpaceId: "s1",
      layout: fixtureLayout(["tab:t1", "tab:t2"]),
      arrangementsBySpace: { s1: s1Arrangement, s2: s2Arrangement },
    }],
    { t1: "main", t2: "main" },
    "duckduckgo",
    false,
  );
  const serialized = JSON.stringify(snapshot);
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: { [SAVE_KEY_V5]: serialized },
  });
  await app.wait(1200);

  expect(app.shows("text:Round Alpha")).toBe(true);
  const roundTripped = JSON.parse(app.storage()[SAVE_KEY_V5] ?? "{}");
  // Mounting the restored live viewport activates it, exactly as it did under
  // v4, which advances only the active tab's volatile lastActiveAt timestamp.
  expect(roundTripped.tabs.t1.lastActiveAt).toBeGreaterThan(10);
  roundTripped.tabs.t1.lastActiveAt = 10;
  expect(roundTripped).toEqual(JSON.parse(serialized));
}, 30000);


test("space switching saves arrangements into the live main window model", async () => {
  const entries = [
    ent("t1", { title: "Arr Alpha", order: 1 }),
    ent("t2", { title: "Arr Beta", order: 2, spaceId: "s2" }),
  ];
  const parkedLayout = {
    center: {
      type: "split", id: 1, axis: "horizontal",
      children: [group(2, ["tab:t1"]), group(3, ["tab:t2"])],
      sizes: [null, null],
    },
  } as any;
  const v5 = {
    tabs: Object.fromEntries(entries.map((t) => [t.id, t])),
    spaces: [persistedSpace("s1"), persistedSpace("s2")],
    windows: [{ id: "main", activeSpaceId: "s1", layout: parkedLayout, arrangementsBySpace: {} }],
    tabOwners: { t1: "main", t2: "main" },
  };
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: { [SAVE_KEY_V5]: JSON.stringify(v5) },
  });
  await app.wait(1200);

  await app.keyboard.press("ctrl+2");
  await app.wait(800);
  await app.keyboard.press("ctrl+1");
  await app.wait(800);

  const saved = JSON.parse(app.storage()[SAVE_KEY_V5] ?? "{}");
  expect(saved.windows[0].arrangementsBySpace).toEqual({
    s1: [["tab:t1"]],
    s2: [["tab:t2"]],
  });
}, 30000);

test("an invalid v5 shape is rejected so storage loading can fall back", () => {
  expect(normalizePersistedV5("not an object")).toBeNull();
  expect(normalizePersistedV5({ tabs: {}, spaces: [], windows: [], tabOwners: {} })).toBeNull();
  expect(normalizePersistedV5({ tabs: {}, spaces: [persistedSpace("s1")], windows: "bad", tabOwners: {} })).toBeNull();
});

test("launching with v4 migrates to v5, preserves the session and never rewrites v4", async () => {
  const v4: PersistedV4 = {
    ...v4Fixture([ent("t1", { title: "Alpha", order: 1 })]),
    searchEngine: "bing",
    contentBlocking: false,
  };
  v4.spaces = [v4Space("s1", [["tab:t1"]])];
  const originalV4 = JSON.stringify(v4);
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: { [SAVE_KEY_V4]: originalV4 },
  });
  await app.wait(1200);

  expect(app.shows("text:Alpha")).toBe(true);
  expect(app.storage()[SAVE_KEY_V4]).toBe(originalV4);
  const migrated = JSON.parse(app.storage()[SAVE_KEY_V5] ?? "{}");
  expect(migrated.windows).toHaveLength(1);
  expect(migrated.windows[0].id).toBe("main");
  expect(migrated.windows[0].arrangementsBySpace).toEqual({ s1: [["tab:t1"]] });
  expect(migrated.spaces[0].arrangement).toBeUndefined();
  expect(migrated.tabOwners).toEqual({ t1: "main" });
  expect(migrated.searchEngine).toBe("bing");
  expect(migrated.contentBlocking).toBe(false);
}, 30000);

test("a valid v5 is preferred over a newer-looking v4 fallback", async () => {
  const v5: PersistedV5 = v5Fixture([ent("t1", { title: "V5 Alpha", order: 1 })]) as PersistedV5;
  const v4 = v4Fixture([ent("t2", { title: "V4 Beta", order: 1 })]);
  const originalV4 = JSON.stringify(v4);
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: { [SAVE_KEY_V5]: JSON.stringify(v5), [SAVE_KEY_V4]: originalV4 },
  });
  await app.wait(1200);

  expect(app.shows("text:V5 Alpha")).toBe(true);
  expect(app.shows("text:V4 Beta")).toBe(false);
  expect(app.storage()[SAVE_KEY_V4]).toBe(originalV4);
}, 30000);

test("corrupt v5 falls back to v4 and leaves the v4 bytes untouched", async () => {
  const v4 = v4Fixture([ent("t2", { title: "Fallback Beta", order: 1 })]);
  const originalV4 = JSON.stringify(v4);
  const corruptBlobs = [
    "{corrupt",
    JSON.stringify({ tabs: {}, spaces: [], windows: [], tabOwners: {} }),
  ];
  for (const corrupt of corruptBlobs) {
    const app = await open("./App.tsx", {
      width: 1200, height: 800, platform: "macos",
      storage: { [SAVE_KEY_V5]: corrupt, [SAVE_KEY_V4]: originalV4 },
    });
    await app.wait(1200);

    expect(app.shows("text:Fallback Beta")).toBe(true);
    expect(app.storage()[SAVE_KEY_V4]).toBe(originalV4);
    const migrated = JSON.parse(app.storage()[SAVE_KEY_V5] ?? "{}");
    expect(migrated.windows?.[0]?.id).toBe("main");
    expect(Object.keys(migrated.tabs ?? {})).toEqual(["t2"]);
  }
}, 30000);
