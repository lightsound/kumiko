import { test, expect } from "nsh/test";
import { classifyNavUrl, sanitizeNavUrl, webMenuItems, handleWebNavMessage, installNavBridge, markdownLink, openExternalNavUrl, NAV_BRIDGE_SCRIPT } from "./src/webnav";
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

test("openExternalNavUrl sanitizes and uses the injected opener", () => {
  const opened: string[] = [];
  const opener = async (url: string) => { opened.push(url); };
  expect(openExternalNavUrl("mailto:a@b.c", opener)).toBe(true);
  expect(openExternalNavUrl("slack://channel", opener)).toBe(true);
  expect(openExternalNavUrl("https://a.example", opener)).toBe(false);
  expect(openExternalNavUrl("javascript:alert(1)", opener)).toBe(false);
  expect(openExternalNavUrl("/relative", opener)).toBe(false);
  expect(opened).toEqual(["mailto:a@b.c", "slack://channel"]);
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

test("handleWebNavMessage dispatches error-page actions to their viewport hooks", () => {
  seed();
  let retries = 0;
  let proceeds = 0;
  const hooks = {
    retryErrorPage: () => retries += 1,
    proceedInsecure: () => proceeds += 1,
  };
  handleWebNavMessage("s1", { type: "kumiko:retry-error-page" }, hooks);
  handleWebNavMessage("s1", { type: "kumiko:proceed-insecure" }, hooks);
  expect(retries).toBe(1);
  expect(proceeds).toBe(1);
  expect(Object.keys(tabs()).length).toBe(3);
  handleWebNavMessage("s1", { type: "kumiko:retry-error-page" });
  handleWebNavMessage("s1", { type: "kumiko:proceed-insecure" });
  expect(retries).toBe(1);
  expect(proceeds).toBe(1);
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

test("webMenuItems adds download actions only for web file URLs", () => {
  const downloaded: string[] = [];
  const actions = { downloadFile: (url: string) => downloaded.push(url) };
  const both = webMenuItems("s1", "https://a.example/file.zip", "", "https://img.example/i.png", actions);
  expect(both.map((i: any) => i.label ?? "separator")).toEqual([
    "Open Link in New Tab",
    "Open Link in Background Tab",
    "Download Linked File",
    "Copy Link",
    "Copy Link as Markdown",
    "separator",
    "Open Image in New Tab",
    "Save Image",
    "Copy Image URL",
  ]);
  (both.find((i: any) => i.label === "Download Linked File") as any).onSelect();
  (both.find((i: any) => i.label === "Save Image") as any).onSelect();
  expect(downloaded).toEqual(["https://a.example/file.zip", "https://img.example/i.png"]);

  const external = webMenuItems("s1", "mailto:a@b.c", "", null, actions);
  expect(external.map((i: any) => i.label)).not.toContain("Download Linked File");
  const blocked = webMenuItems("s1", "javascript:alert(1)", "", "data:image/png,x", actions);
  expect(blocked).toEqual([]);
});

// the bridge against a stubbed window: listeners are captured, postMessage
// payloads collected, clicks dispatched by hand
function installBridge() {
  const listeners = new Map<string, any[]>();
  const posted: any[] = [];
  const timeouts: any[] = [];
  const win: any = {
    addEventListener(type: string, fn: any) {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    setTimeout(fn: any, ms: number) {
      timeouts.push({ fn, ms });
      return timeouts.length;
    },
    nsh: { postMessage(d: string) { posted.push(JSON.parse(d)); } },
  };
  installNavBridge(win);
  return {
    win,
    posted,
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
  expect(NAV_BRIDGE_SCRIPT.includes("kumiko:hover")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("auxclick")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("mouseover")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("mouseout")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("win.open =")).toBe(false);
  expect(NAV_BRIDGE_SCRIPT.includes("win.setTimeout")).toBe(true);
});

test("copy link as markdown uses the tab copy format", () => {
  expect(markdownLink("Example", "https://a.example/x")).toBe("- [Example](https://a.example/x)");
  expect(markdownLink("", "https://a.example/x")).toBe("- [https://a.example/x](https://a.example/x)");
});

test("nav bridge leaves click activation to native capture", () => {
  const b = installBridge();
  for (const [url, over] of [
    ["https://a.example/x", {}],
    ["https://b.example/y", { metaKey: true }],
    ["mailto:a@b.c", {}],
  ] as const) {
    const click = fakeEvent(fakeTarget(fakeAnchor(url, "_blank"), null), over);
    b.fire("click", click);
    expect(click.defaultPrevented).toBe(false);
  }
  expect(b.posted).toEqual([]);
});

test("nav bridge script keeps middle-click capture", () => {
  const b = installBridge();
  const mid = fakeEvent(fakeTarget(fakeAnchor("https://c.example/z"), null), { button: 1 });
  b.fire("auxclick", mid);
  expect(mid.defaultPrevented).toBe(true);
  expect(b.posted).toContainEqual({ type: "kumiko:open-tab", url: "https://c.example/z", background: true });

  // middle button other than 1 is not ours
  b.posted.length = 0;
  b.fire("auxclick", fakeEvent(fakeTarget(fakeAnchor("https://e.example/v"), null), { button: 2 }));
  expect(b.posted).toEqual([]);
});

test("nav bridge middle clicks route external schemes and refuse dangerous ones", () => {
  const b = installBridge();
  const mail = fakeEvent(fakeTarget(fakeAnchor("mailto:a@b.c"), null), { button: 1 });
  b.fire("auxclick", mail);
  expect(mail.defaultPrevented).toBe(true);
  expect(b.posted).toContainEqual({ type: "kumiko:open-external", url: "mailto:a@b.c" });

  b.posted.length = 0;
  const js = fakeEvent(fakeTarget(fakeAnchor("javascript:alert(1)"), null), { button: 1 });
  b.fire("auxclick", js);
  expect(js.defaultPrevented).toBe(true);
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

test("handleWebNavMessage routes sanitized hover state to the viewport hook", () => {
  seed();
  const seen: (string | null)[] = [];
  const hooks = { hover: (url: string | null) => seen.push(url) };
  handleWebNavMessage("s1", { type: "kumiko:hover", url: " https://a.example/x " }, hooks);
  handleWebNavMessage("s1", { type: "kumiko:hover" }, hooks);
  handleWebNavMessage("s1", { type: "kumiko:hover", url: "javascript:alert(1)" }, hooks);
  handleWebNavMessage("s1", { type: "kumiko:hover", url: "/relative" }, hooks);
  expect(seen).toEqual(["https://a.example/x", null]);
  expect(Object.keys(tabs()).length).toBe(3);
});

test("nav bridge reports link hover once and clears once outside links", () => {
  const b = installBridge();
  const anchor = fakeAnchor("https://a.example/x");
  const inside = fakeTarget(anchor, null);
  b.fire("mouseover", fakeEvent(inside));
  expect(b.posted).toEqual([{ type: "kumiko:hover", url: "https://a.example/x" }]);

  // moving across descendants of the same anchor is not a display-state change
  b.fire("mouseover", fakeEvent(fakeTarget(anchor, null)));
  b.fire("mouseout", fakeEvent(inside, { relatedTarget: fakeTarget(anchor, null) }));
  expect(b.posted.length).toBe(1);

  // the first non-link mouseover clears; moving across more non-links posts nothing
  b.fire("mouseover", fakeEvent(fakeTarget(null, null)));
  expect(b.posted).toEqual([
    { type: "kumiko:hover", url: "https://a.example/x" },
    { type: "kumiko:hover" },
  ]);
  b.fire("mouseover", fakeEvent(fakeTarget(null, null)));
  expect(b.posted.length).toBe(2);
});

test("nav bridge coalesces direct anchor-to-anchor movement", () => {
  const b = installBridge();
  const a = fakeAnchor("https://a.example/x");
  const targetA = fakeTarget(a, null);
  const targetB = fakeTarget(fakeAnchor("https://b.example/y"), null);
  b.fire("mouseover", fakeEvent(targetA));
  b.fire("mouseout", fakeEvent(targetA, { relatedTarget: targetB }));
  b.fire("mouseover", fakeEvent(targetB));
  expect(b.posted).toEqual([
    { type: "kumiko:hover", url: "https://a.example/x" },
    { type: "kumiko:hover", url: "https://b.example/y" },
  ]);

  // leaving the window has no related target, so the status still clears
  b.fire("mouseout", fakeEvent(targetB, { relatedTarget: null }));
  expect(b.posted).toEqual([
    { type: "kumiko:hover", url: "https://a.example/x" },
    { type: "kumiko:hover", url: "https://b.example/y" },
    { type: "kumiko:hover" },
  ]);
});

test("nav bridge hover supports svg hrefs and skips blocked schemes", () => {
  const b = installBridge();
  const svgAnchor = { href: { baseVal: "https://svg.example/x" }, textContent: "svg", hasAttribute: () => false };
  b.fire("mouseover", fakeEvent(fakeTarget(svgAnchor, null)));
  expect(b.posted).toEqual([{ type: "kumiko:hover", url: "https://svg.example/x" }]);

  b.fire("mouseover", fakeEvent(fakeTarget(fakeAnchor("javascript:alert(1)"), null)));
  expect(b.posted).toEqual([
    { type: "kumiko:hover", url: "https://svg.example/x" },
    { type: "kumiko:hover" },
  ]);
  b.posted.length = 0;
  b.fire("mouseover", fakeEvent(fakeTarget(fakeAnchor("javascript:alert(1)"), null)));
  expect(b.posted).toEqual([]);
});
