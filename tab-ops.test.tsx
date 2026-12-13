import { test, open, expect } from "nsh/test";

const SAVE_KEY = "kumiko-state-v4";

const tab = (id: string, url: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, url, title, kind: "normal", spaceId: "s1", sleeping: false,
  scrollY: 0, lastActiveAt: 1, order: 1, favicon: "", ...extra,
});

// a persisted state with the given tabs: awake tabs of the active space sit in
// the first center group, awake tabs of other spaces in a parking group after it
function seed(tabs: any[], spaces: any[] = [{ id: "s1", name: "Main", icon: "🏠", arrangement: null }], activeSpaceId = "s1") {
  const key = (t: any) => `tab:${t.id}`;
  const activeKeys = tabs.filter((t) => !t.sleeping && (t.kind === "favorite" || t.spaceId === activeSpaceId)).map(key);
  const parkedKeys = tabs.filter((t) => !t.sleeping && t.kind !== "favorite" && t.spaceId !== activeSpaceId).map(key);
  const groups = [
    { type: "tabs", id: 2, panels: activeKeys, activeIndex: 0 },
    ...(parkedKeys.length ? [{ type: "tabs", id: 3, panels: parkedKeys, activeIndex: 0 }] : []),
  ];
  if (!activeKeys.length && !parkedKeys.length) groups[0].panels = [];
  return {
    tabs: Object.fromEntries(tabs.map((t) => [t.id, t])),
    spaces,
    activeSpaceId,
    layout: {
      center: { type: "split", id: 1, axis: "horizontal", children: groups, sizes: groups.map(() => null) },
      left: {
        layout: {
          type: "split", axis: "vertical", id: 4,
          children: [
            { type: "split", id: 5, axis: "horizontal", children: [{ type: "tabs", id: 6, panels: ["favorites"], activeIndex: 0 }], sizes: [null] },
            { type: "split", id: 7, axis: "horizontal", children: [{ type: "tabs", id: 8, panels: ["tabs"], activeIndex: 0 }], sizes: [null] },
          ],
          sizes: [null, null],
        },
        size: 230, open: true,
      },
      bottom: {
        layout: { type: "split", id: 9, axis: "horizontal", children: [{ type: "tabs", id: 10, panels: ["extensions"], activeIndex: 0 }], sizes: [null] },
        size: 100, open: false,
      },
    },
  };
}

const openSeeded = (tabs: any[], spaces?: any[], activeSpaceId?: string) =>
  open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: { [SAVE_KEY]: JSON.stringify(seed(tabs, spaces, activeSpaceId)) },
  });

test("context menu pins and unpins a tab", async () => {
  const app = await openSeeded([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  expect(app.shows("text:Pinned")).toBe(false);
  await app.rightClick("Alpha");
  const menu = app.menu();
  if (!menu?.some((m) => m.label === "Pin Tab")) throw new Error(`no Pin Tab in menu: ${JSON.stringify(menu)}`);
  await app.chooseMenuItem("Pin Tab");
  await app.waitFor("text:Pinned");
  await app.rightClick("Alpha");
  await app.chooseMenuItem("Unpin Tab");
  await app.wait(400);
  expect(app.shows("text:Pinned")).toBe(false);
}, 25000);

test("copy as markdown writes one link per line", async () => {
  const app = await openSeeded([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  await app.rightClick("Alpha");
  await app.chooseMenuItem("Copy as Markdown");
  await app.wait(300);
  expect(app.clipboard()).toBe("- [Alpha](https://a.example)");
}, 20000);

test("copy as markdown covers a multi-selection", async () => {
  const app = await openSeeded([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  await app.rightClick("Alpha");
  await app.closeMenu();
  await app.keyboard.down("mod");
  await app.press("Beta");
  await app.keyboard.up("mod");
  await app.rightClick("Beta");
  await app.chooseMenuItem("Copy 2 as Markdown");
  await app.wait(300);
  expect(app.clipboard()).toBe("- [Alpha](https://a.example)\n- [Beta](https://b.example)");
}, 25000);

test("mod+digit activates a tab and mod+w closes it", async () => {
  const app = await openSeeded([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  await app.keyboard.press("mod+2");
  await app.keyboard.press("mod+w");
  // close protection is asynchronous: the native probe round trip must settle
  // (or time out worst-case) before the commit lands
  await app.wait(1400);
  expect(app.shows("text:Beta")).toBe(false);
  expect(app.shows("text:Alpha")).toBe(true);
}, 25000);

test("ctrl+tab cycles tabs in the focused group", async () => {
  const app = await openSeeded([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
    tab("t3", "https://c.example", "Gamma"),
  ]);
  await app.wait(1200);
  // Alpha active -> ctrl+tab Beta -> ctrl+tab Gamma -> ctrl+shift+tab Beta;
  // mod+w then closes the active one (Beta), leaving Alpha and Gamma
  await app.keyboard.press("ctrl+tab");
  await app.keyboard.press("ctrl+tab");
  await app.keyboard.press("ctrl+shift+tab");
  await app.keyboard.press("mod+w");
  // close protection is asynchronous: the probe settles or times out first
  await app.wait(1400);
  expect(app.shows("text:Alpha")).toBe(true);
  expect(app.shows("text:Beta")).toBe(false);
  expect(app.shows("text:Gamma")).toBe(true);
}, 25000);

test("ctrl+digit switches spaces", async () => {
  const app = await openSeeded(
    [
      tab("t1", "https://a.example", "Alpha"),
      tab("t3", "https://c.example", "Gamma", { spaceId: "s2", order: 3 }),
    ],
    [
      { id: "s1", name: "Main", icon: "🏠", arrangement: null },
      { id: "s2", name: "Two", icon: "🌙", arrangement: null },
    ],
  );
  await app.wait(1200);
  expect(app.shows("text:Alpha")).toBe(true);
  expect(app.shows("text:Gamma")).toBe(false);
  await app.keyboard.press("ctrl+2");
  await app.wait(600);
  expect(app.shows("text:Gamma")).toBe(true);
  expect(app.shows("text:Alpha")).toBe(false);
  await app.keyboard.press("ctrl+1");
  await app.wait(600);
  expect(app.shows("text:Alpha")).toBe(true);
}, 30000);
