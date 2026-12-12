import { test, expect } from "nsh/test";
import { classifyNavUrl, sanitizeNavUrl, webMenuItems, handleWebNavMessage, installNavBridge, markdownLink, NAV_BRIDGE_SCRIPT } from "./src/webnav";
import {
  tabs, spaces, activeSpaceId, layout, focusedGroupId, panelKey,
  allGroupsInCenter, openUrlInNewTab,
} from "./src/store";

test("classifyNavUrl routes web, external and blocked schemes", () => {
  expect(classifyNavUrl("https://a.example/x")).toBe("tab");
  expect(classifyNavUrl("http://a.example")).toBe("tab");
  expect(classifyNavUrl("HTTPS://A.EXAMPLE")).toBe("tab");
  expect(classifyNavUrl("mailto:a@b.c")).toBe("external");
  expect(classifyNavUrl("tel:+12345")).toBe("external");
  expect(classifyNavUrl("slack://channel")).toBe("external");
  expect(classifyNavUrl("javascript:alert(1)")).toBe("ignore");
  expect(classifyNavUrl("JAVASCRIPT:alert(1)")).toBe("ignore");
  expect(classifyNavUrl("data:text/html,x")).toBe("ignore");
  expect(classifyNavUrl("file:///etc/passwd")).toBe("ignore");
  expect(classifyNavUrl("blob:https://a.example/1")).toBe("ignore");
  expect(classifyNavUrl("not a url")).toBe("ignore");
});

test("sanitizeNavUrl refuses non-absolute and blocked urls", () => {
  expect(sanitizeNavUrl("https://a.example/x")).toBe("https://a.example/x");
  expect(sanitizeNavUrl("  mailto:a@b.c ")).toBe("mailto:a@b.c");
  expect(sanitizeNavUrl("/relative/path")).toBe(null);
  expect(sanitizeNavUrl("javascript:alert(1)")).toBe(null);
  expect(sanitizeNavUrl("java\tscript:alert(1)")).toBe(null);
  expect(sanitizeNavUrl("data:text/html,x")).toBe(null);
  expect(sanitizeNavUrl("")).toBe(null);
  expect(sanitizeNavUrl(42)).toBe(null);
  expect(sanitizeNavUrl(null)).toBe(null);
});

const ent = (id: string, order: number) => ({
  id, url: `https://${id}.example`, title: id, kind: "normal" as const,
  spaceId: "s1", sleeping: false, scrollY: 0, lastActiveAt: 1, order, favicon: "",
});

function seed() {
  tabs.set({ s1: ent("s1", 1), s2: ent("s2", 2), s3: ent("s3", 3) });
  spaces.set([{ id: "s1", name: "Main", icon: "🏠", arrangement: null }]);
  activeSpaceId.set("s1");
  focusedGroupId.set(20);
  layout.set({
    center: {
      type: "split", id: 1, axis: "horizontal",
      children: [
        { type: "tabs", id: 10, panels: [panelKey("s1"), panelKey("s2")], activeIndex: 0 },
        { type: "tabs", id: 20, panels: [panelKey("s3")], activeIndex: 0 },
      ],
      sizes: [null, null],
    },
  } as any);
}

const group = (id: number) => allGroupsInCenter(layout()).find((g) => g.id === id);

test("openUrlInNewTab places the tab in the source tab's group", () => {
  seed();
  const id = openUrlInNewTab("https://new.example", "s1");
  expect(id).not.toBe(null);
  expect(tabs()[id!]?.spaceId).toBe("s1");
  const g = group(10)!;
  expect(g.panels).toContain(panelKey(id!));
  // foreground: the new panel is active in its own group, not the focused one
  expect(g.panels[g.activeIndex]).toBe(panelKey(id!));
  expect(group(20)!.panels).not.toContain(panelKey(id!));
  expect(focusedGroupId()).toBe(10);
});

test("openUrlInNewTab background keeps the active panel", () => {
  seed();
  const first = openUrlInNewTab("https://first.example", "s1");
  const second = openUrlInNewTab("https://bg.example", "s1", { background: true });
  const g = group(10)!;
  expect(g.panels).toContain(panelKey(second!));
  expect(g.panels[g.activeIndex]).toBe(panelKey(first!));
  expect(focusedGroupId()).toBe(10);
});

test("openUrlInNewTab returns null for an unknown source tab", () => {
  seed();
  expect(openUrlInNewTab("https://x.example", "missing")).toBe(null);
});

test("handleWebNavMessage opens reported urls as tabs", () => {
  seed();
  handleWebNavMessage("s1", { type: "kumiko:open-tab", url: "https://msg.example", background: true });
  const ids = Object.keys(tabs()).filter((k) => tabs()[k].url === "https://msg.example");
  expect(ids.length).toBe(1);
  const g = group(10)!;
  expect(g.panels).toContain(panelKey(ids[0]));
  expect(g.panels[g.activeIndex]).not.toBe(panelKey(ids[0]));
  // blocked and external urls never become tabs
  handleWebNavMessage("s1", { type: "kumiko:open-tab", url: "javascript:alert(1)" });
  handleWebNavMessage("s1", { type: "kumiko:open-external", url: "mailto:a@b.c" });
  expect(Object.values(tabs()).filter((t) => t.url.startsWith("javascript:") || t.url.startsWith("mailto:")).length).toBe(0);
});

test("webMenuItems builds link and image sections", () => {
  const both = webMenuItems("s1", "https://a.example/x", "Example", "https://img.example/i.png");
  expect(both.map((i: any) => i.label ?? "separator")).toEqual([
    "Open Link in New Tab",
    "Open Link in Background Tab",
    "Copy Link",
    "Copy Link as Markdown",
    "separator",
    "Open Image in New Tab",
    "Copy Image URL",
  ]);
  const linkOnly = webMenuItems("s1", "https://a.example/x", "", null);
  expect(linkOnly.map((i: any) => i.label ?? "separator")).toEqual([
    "Open Link in New Tab",
    "Open Link in Background Tab",
    "Copy Link",
    "Copy Link as Markdown",
  ]);
  const external = webMenuItems("s1", "mailto:a@b.c", "", null);
  expect(external.map((i: any) => i.label ?? "separator")).toEqual([
    "Open Link",
    "Copy Link",
    "Copy Link as Markdown",
  ]);
  expect(webMenuItems("s1", "javascript:alert(1)", "", "data:image/png,x")).toEqual([]);
});

// the bridge against a stubbed window: listeners are captured, postMessage
// payloads collected, clicks dispatched by hand
function installBridge() {
  const listeners = new Map<string, any[]>();
  const posted: any[] = [];
  const openCalls: any[] = [];
  const openResult = { original: true };
  const timeouts: any[] = [];
  class FakeURL {
    href: string;
    constructor(u: string, b?: string) {
      this.href = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u) ? u : (b || "") + u;
    }
  }
  const win: any = {
    location: { href: "https://page.example/dir/" },
    URL: FakeURL,
    addEventListener(type: string, fn: any) {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    setTimeout(fn: any, ms: number) {
      timeouts.push({ fn, ms });
      return timeouts.length;
    },
    open(...args: any[]) {
      openCalls.push(args);
      return openResult;
    },
    nsh: { postMessage(d: string) { posted.push(JSON.parse(d)); } },
  };
  installNavBridge(win);
  return {
    win,
    posted,
    openCalls,
    openResult,
    fire(type: string, ev: any) {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    },
  };
}

const fakeTarget = (anchor: any, img: any) => ({
  closest(sel: string) {
    if (sel === "a[href],area[href]") return anchor;
    if (sel === "img") return img;
    return null;
  },
});

const fakeEvent = (target: any, over: any = {}) => {
  const e: any = { target, defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, ...over };
  e.preventDefault = () => { e.defaultPrevented = true; };
  return e;
};

const fakeAnchor = (href: string, target = "") => ({
  href, target, textContent: "  Example\n link ", hasAttribute: () => false,
});

test("NAV_BRIDGE_SCRIPT embeds the self-contained installer", () => {
  expect(typeof NAV_BRIDGE_SCRIPT).toBe("string");
  expect(NAV_BRIDGE_SCRIPT.length > 1000).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("__kumikoNav")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("kumiko:open-tab")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("kumiko:context-menu")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("win.setTimeout")).toBe(true);
});

test("copy link as markdown uses the tab copy format", () => {
  expect(markdownLink("Example", "https://a.example/x")).toBe("- [Example](https://a.example/x)");
  expect(markdownLink("", "https://a.example/x")).toBe("- [https://a.example/x](https://a.example/x)");
});

test("nav bridge script opens target=_blank and modified clicks", () => {
  const b = installBridge();
  const blank = fakeEvent(fakeTarget(fakeAnchor("https://a.example/x", "_blank"), null));
  b.fire("click", blank);
  expect(blank.defaultPrevented).toBe(true);
  expect(b.posted).toContainEqual({ type: "kumiko:open-tab", url: "https://a.example/x", background: false });

  b.posted.length = 0;
  const mod = fakeEvent(fakeTarget(fakeAnchor("https://b.example/y"), null), { metaKey: true });
  b.fire("click", mod);
  expect(mod.defaultPrevented).toBe(true);
  expect(b.posted).toContainEqual({ type: "kumiko:open-tab", url: "https://b.example/y", background: true });

  b.posted.length = 0;
  const mid = fakeEvent(fakeTarget(fakeAnchor("https://c.example/z"), null), { button: 1 });
  b.fire("auxclick", mid);
  expect(mid.defaultPrevented).toBe(true);
  expect(b.posted).toContainEqual({ type: "kumiko:open-tab", url: "https://c.example/z", background: true });

  // a plain click stays with the webview: nothing posted, nothing prevented
  b.posted.length = 0;
  const plain = fakeEvent(fakeTarget(fakeAnchor("https://d.example/w"), null));
  b.fire("click", plain);
  expect(plain.defaultPrevented).toBe(false);
  expect(b.posted).toEqual([]);

  // middle button other than 1 is not ours
  b.posted.length = 0;
  b.fire("auxclick", fakeEvent(fakeTarget(fakeAnchor("https://e.example/v"), null), { button: 2 }));
  expect(b.posted).toEqual([]);
});

test("nav bridge script routes external schemes and refuses dangerous ones", () => {
  const b = installBridge();
  const mail = fakeEvent(fakeTarget(fakeAnchor("mailto:a@b.c"), null));
  b.fire("click", mail);
  expect(mail.defaultPrevented).toBe(true);
  expect(b.posted).toContainEqual({ type: "kumiko:open-external", url: "mailto:a@b.c" });

  b.posted.length = 0;
  const js = fakeEvent(fakeTarget(fakeAnchor("javascript:alert(1)"), null));
  b.fire("click", js);
  expect(js.defaultPrevented).toBe(false);
  expect(b.posted).toEqual([]);
});

test("nav bridge script reports context menus only over links and images", () => {
  const b = installBridge();
  const both = fakeEvent(fakeTarget(
    fakeAnchor("https://a.example/x"),
    { currentSrc: "https://img.example/i.png", src: "" },
  ));
  b.fire("contextmenu", both);
  expect(both.defaultPrevented).toBe(true);
  expect(b.posted).toEqual([{
    type: "kumiko:context-menu",
    link: { url: "https://a.example/x", text: "Example link" },
    image: { url: "https://img.example/i.png" },
  }]);

  // plain text keeps the platform menu
  b.posted.length = 0;
  const plain = fakeEvent(fakeTarget(null, null));
  b.fire("contextmenu", plain);
  expect(plain.defaultPrevented).toBe(false);
  expect(b.posted).toEqual([]);

  // a page that already handled the menu keeps it
  b.posted.length = 0;
  const handled = fakeEvent(fakeTarget(fakeAnchor("https://a.example/x"), null), { defaultPrevented: true });
  b.fire("contextmenu", handled);
  expect(b.posted).toEqual([]);
});

test("nav bridge script captures window.open as a foreground tab", () => {
  const b = installBridge();
  const ret = b.win.open("https://o.example/p?q=1", "_blank");
  expect(ret).toBe(null);
  expect(b.posted).toContainEqual({ type: "kumiko:open-tab", url: "https://o.example/p?q=1", background: false });
  b.posted.length = 0;
  b.win.open("", "_blank");
  expect(b.posted).toEqual([]);
});

test("nav bridge script delegates same-frame window.open targets", () => {
  const b = installBridge();
  for (const target of ["_self", "_parent", "_top"]) {
    const ret = b.win.open("https://same.example/x", target, "width=200");
    expect(ret).toBe(b.openResult);
  }
  expect(b.openCalls).toEqual([
    ["https://same.example/x", "_self", "width=200"],
    ["https://same.example/x", "_parent", "width=200"],
    ["https://same.example/x", "_top", "width=200"],
  ]);
  expect(b.posted).toEqual([]);
});
