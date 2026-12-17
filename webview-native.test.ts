// headless native-component introspection regression coverage for the custom
// webview wiring: the props the viewport passes into `kumiko/webview` feed the
// extension browser-tab model (browserActive/browserOrder) and the privacy
// surface (incognito/contentBlocking), so wrong wiring is not cosmetic.
// headless NSH never gives the custom WKWebView a real page load; the native
// events here are synthetic ones driven through nsh/test's nativeEvent, and
// every assertion is on a real kumiko state effect, not on the test api itself.
import { test, open, expect, type App, type LayoutTreeNode } from "nsh/test";
import { v5StorageOf } from "./test-persistence-seed";

const tab = (id: string, url: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, url, title, kind: "normal", spaceId: "s1", sleeping: false,
  scrollY: 0, lastActiveAt: 1, order: 1, favicon: "", ...extra,
});

// left dock holding the vertical tab list: the tab rows the tests activate
// through are its ui, so seeds that press rows must include it
function shellLeft(base: number) {
  return {
    layout: {
      type: "split", axis: "vertical", id: base,
      children: [
        { type: "split", id: base + 1, axis: "horizontal", children: [{ type: "tabs", id: base + 2, panels: ["favorites"], activeIndex: 0 }], sizes: [null] },
        { type: "split", id: base + 3, axis: "horizontal", children: [{ type: "tabs", id: base + 4, panels: ["tabs"], activeIndex: 0 }], sizes: [null] },
      ],
      sizes: [null, null],
    },
    size: 230,
    open: true,
  };
}

function singleTabSeed(extra: Record<string, unknown> = {}) {
  return {
    tabs: { t1: tab("t1", "https://a.example", "Alpha") },
    spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
    activeSpaceId: "s1",
    layout: {
      center: {
        type: "split", id: 1, axis: "horizontal",
        children: [{ type: "tabs", id: 2, panels: ["tab:t1"], activeIndex: 0 }],
        sizes: [null],
      },
      left: shellLeft(10),
    },
    ...extra,
  };
}

// two normal tabs in two separate visible center groups: each group displays
// its one tab, so both webviews are visibly mounted at the same time
function splitSeed() {
  return {
    tabs: {
      t1: tab("t1", "https://a.example", "Alpha", { order: 1 }),
      t2: tab("t2", "https://b.example", "Beta", { order: 2 }),
    },
    spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
    activeSpaceId: "s1",
    layout: {
      center: {
        type: "split", id: 1, axis: "horizontal",
        children: [
          { type: "tabs", id: 2, panels: ["tab:t1"], activeIndex: 0 },
          { type: "tabs", id: 3, panels: ["tab:t2"], activeIndex: 0 },
        ],
        sizes: [null, null],
      },
      left: shellLeft(10),
    },
  };
}

function openSeeded(seed: Record<string, unknown>) {
  return open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    storage: v5StorageOf(seed),
  });
}

// the registered native component behind a viewport's testID, with its props
// as the plain object the headless run keeps. throws rather than returning
// null so a missing mount fails the test with a readable message.
function nativeWebview(app: App, testId: string): { name: string; props: Record<string, unknown> } {
  const component = app.nativeProps(`id:${testId}`);
  if (!component) throw new Error(`no native component mounted for id:${testId}`);
  return { name: component.name, props: (component.props ?? {}) as Record<string, unknown> };
}

function browserActiveOf(app: App, testId: string): unknown {
  return nativeWebview(app, testId).props.browserActive;
}

// every webview host testID in the layout tree, hidden ones included: an
// inactive panel of a tab group stays mounted (hidden, zero-sized), so the
// tree is the one place generated tab ids can be discovered from
function collectWebviewTestIds(nodes: LayoutTreeNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (typeof node.testID === "string" && node.testID.startsWith("webview-")) out.push(node.testID);
    collectWebviewTestIds(node.children, out);
  }
  return out;
}

test("an active normal tab's native webview props carry the browser-shell wiring", async () => {
  const app = await openSeeded(singleTabSeed());
  await app.wait(1200);

  const { name, props } = nativeWebview(app, "webview-t1");
  expect(name).toBe("kumiko/webview");
  // the seeded page the webview is pointed at
  expect(props.src).toBe("https://a.example");
  // privacy surface: a birth-normal tab is never incognito, and protection
  // defaults on without a persisted opt-out
  expect(props.incognito).toBe(false);
  expect(props.contentBlocking).toBe(true);
  // extension browser-tab model: the only tab of the single group is the
  // active one, ordered by its entity order key
  expect(props.browserActive).toBe(true);
  expect(props.browserOrder).toBe(1);
  // default zoom wiring
  expect(props.pageZoom).toBe(1);
}, 30000);

test("browser-active state follows real tab-row activation across two visible split groups", async () => {
  const app = await openSeeded(splitSeed());
  await app.wait(1200);

  // measured mount behavior: both groups display their one panel, so both
  // webviews are mounted at once — neither is a hidden or dropped row
  expect(app.count("id:webview-t1")).toBe(1);
  expect(app.count("id:webview-t2")).toBe(1);

  // exactly one of the mounted webviews carries the active marker at any
  // time: the extension browser-tab model has one active tab per window.
  // which of the two starts active is deliberately NOT pinned here — startup
  // orientation is a DockArea mount-report ordering artifact, not a product
  // contract, and this test exists for the activation wiring instead.
  const oneActive = () =>
    (browserActiveOf(app, "webview-t1") === true) !== (browserActiveOf(app, "webview-t2") === true);
  await app.waitUntil(oneActive);

  // activate whichever is inactive through the real tab-row ui: the marker
  // must move to its webview and leave the other
  const inactiveAtStart = browserActiveOf(app, "webview-t1") === true ? "t2" : "t1";
  const activeAtStart = inactiveAtStart === "t2" ? "t1" : "t2";
  await app.press(`id:win:main:tab-row:${inactiveAtStart}`);
  await app.waitUntil(() =>
    browserActiveOf(app, `webview-${inactiveAtStart}`) === true && browserActiveOf(app, `webview-${activeAtStart}`) === false
  );
  expect(app.count("id:webview-t1")).toBe(1);
  expect(app.count("id:webview-t2")).toBe(1);

  // and back again, proving the binding updates in both directions rather
  // than being a one-time mount computation
  await app.press(`id:win:main:tab-row:${activeAtStart}`);
  await app.waitUntil(() =>
    browserActiveOf(app, `webview-${activeAtStart}`) === true && browserActiveOf(app, `webview-${inactiveAtStart}`) === false
  );
}, 30000);

test("a persisted content-blocking opt-out reaches the native webview prop", async () => {
  const app = await openSeeded(singleTabSeed({ contentBlocking: false }));
  await app.wait(1200);

  const { props } = nativeWebview(app, "webview-t1");
  expect(props.contentBlocking).toBe(false);
}, 30000);

test("a synthetic navigation state event updates the address bar and the tab title", async () => {
  const app = await openSeeded(singleTabSeed());
  await app.wait(1200);
  expect(app.value("id:addr")).toBe("https://a.example");
  expect(app.shows("text:Alpha")).toBe(true);

  await app.nativeEvent("id:webview-t1", "navigationStateChange", {
    url: "https://a.example/next",
    title: "Alpha Next",
    loading: false,
    canGoBack: true,
    canGoForward: false,
  });

  // the real navigation-state handler: nav signal feeding the address input,
  // and the entity title patch feeding the tab row
  await app.waitUntil(() => app.value("id:addr") === "https://a.example/next");
  await app.waitUntil(() => app.shows("text:Alpha Next"));
  expect(app.shows("text:Alpha")).toBe(false);
}, 30000);

test("a private tab created through the command palette mounts an incognito native webview", async () => {
  const app = await openSeeded(singleTabSeed());
  await app.wait(1200);

  // the real user path: the menu shortcut opens the command palette in its
  // private mode, whose top action creates the private tab
  await app.keyboard.press("mod+shift+n");
  await app.waitFor("text:New Private Tab");
  await app.press("New Private Tab");

  // the generated entity id is intentionally not fixed, so the new webview
  // host is discovered in the layout tree instead of addressed by a guessed
  // id. measured: the seeded normal tab's host stays mounted but hidden once
  // the private tab takes its group's active slot, so discovery filters the
  // seeded id out rather than expecting it gone.
  await app.waitUntil(() => collectWebviewTestIds(app.layoutTree()).some((id) => id !== "webview-t1"));
  const discovered = collectWebviewTestIds(app.layoutTree()).filter((id) => id !== "webview-t1");
  expect(discovered).toHaveLength(1);

  // the privacy wiring this test exists for: a birth-private tab's webview is
  // incognito from its first mount, and as the freshly activated tab it
  // carries the browser-active marker
  await app.waitUntil(() => browserActiveOf(app, discovered[0]) === true);
  const { name, props } = nativeWebview(app, discovered[0]);
  expect(name).toBe("kumiko/webview");
  expect(props.incognito).toBe(true);
}, 30000);
