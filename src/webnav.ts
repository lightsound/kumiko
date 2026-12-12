// web content navigation bridge: the before-content script captures middle
// clicks and link/image context menus inside pages and reports them over the
// same window.nsh.postMessage channel as the scroll,
// title and favicon reports. its message types are "kumiko:*" namespaced so
// they never collide with the bare names those reports use.
import { Clipboard, openUrl } from "nsh";
import { Menu, type MenuItem } from "nsh/desktop";
import { openUrlInNewTab } from "./store";

// runs before the page's own scripts on every document. the guard keeps a
// second run in the same window (a document the engine revisits) from
// stacking listeners; window.nsh may land a beat after the script, so the
// install retries briefly before giving up. the body stays self-contained
// because the injected source below is its compiled .toString()
export function installNavBridge(win: any): void {
  if (win.__kumikoNav) return;
  win.__kumikoNav = true;
  var install = function() {
    var post = function(m: any) {
      try { win.nsh.postMessage(JSON.stringify(m)); } catch (e) {}
    };
    var SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
    var BLOCKED: any = { javascript: 1, data: 1, file: 1, blob: 1, vbscript: 1, filesystem: 1, about: 1, chrome: 1, "chrome-extension": 1 };
    var schemeOf = function(url: string) {
      var m = SCHEME.exec(url);
      return m ? m[1].toLowerCase() : "";
    };
    var isWeb = function(url: string) { var s = schemeOf(url); return s === "http" || s === "https"; };
    var isExternal = function(url: string) { var s = schemeOf(url); return !!s && !isWeb(url) && !BLOCKED[s]; };
    // SVG links expose href/target as SVGAnimatedString, not strings
    var hrefOf = function(a: any) {
      var h = a.href;
      return typeof h === "string" ? h : (h && h.baseVal) || "";
    };
    var anchorOf = function(t: any) {
      if (!t || !t.closest) return null;
      try { return t.closest("a[href],area[href]"); } catch (e) { return null; }
    };
    var imageOf = function(t: any) {
      if (!t || !t.closest) return null;
      try { return t.closest("img"); } catch (e) { return null; }
    };
    var postOpen = function(url: string, background: boolean) {
      if (isWeb(url)) post({ type: "kumiko:open-tab", url: url, background: !!background });
      else if (isExternal(url)) post({ type: "kumiko:open-external", url: url });
    };
    // the status overlay's page-side state: only transitions across the
    // link/no-link boundary (or between different urls) are worth a post
    var hoverUrl = "";
    var usableHoverUrl = function(t: any) {
      var a = anchorOf(t);
      if (!a) return "";
      var url = hrefOf(a);
      return url && (isWeb(url) || isExternal(url)) ? url : "";
    };
    var postHover = function(url: string) {
      if (url === hoverUrl) return;
      hoverUrl = url;
      if (url) post({ type: "kumiko:hover", url: url });
      else post({ type: "kumiko:hover" });
    };
    var onHoverOver = function(e: any) {
      postHover(usableHoverUrl(e.target));
    };
    var onHoverOut = function(e: any) {
      if (!anchorOf(e.target)) return;
      // the related target is where the pointer actually went: inside the
      // same anchor this is a no-op, in another anchor it is that url once,
      // and outside anchors it clears — no clear/post pair between links
      postHover(usableHoverUrl(e.relatedTarget));
    };
    var onAux = function(e: any) {
      if (e.button !== 1) return; // middle click only; the right button is contextmenu
      var a = anchorOf(e.target);
      if (!a) return;
      var url = hrefOf(a);
      if (!url) return;
      if (isWeb(url) && a.hasAttribute && a.hasAttribute("download")) return;
      e.preventDefault();
      postOpen(url, true);
    };
    var onMenu = function(e: any) {
      if (e.defaultPrevented) return; // the page already handled its own menu
      var t = e.target;
      var a = anchorOf(t);
      var img = imageOf(t);
      var linkUrl = a ? hrefOf(a) : "";
      var linkOk = !!linkUrl && (isWeb(linkUrl) || isExternal(linkUrl));
      var imgUrl = "";
      if (img) {
        var u = img.currentSrc || img.src || "";
        if (isWeb(u) || isExternal(u)) imgUrl = u;
      }
      // text, inputs and plain imagery keep the platform's own menu
      if (!linkOk && !imgUrl) return;
      e.preventDefault();
      var m: any = { type: "kumiko:context-menu" };
      if (linkOk) {
        m.link = { url: linkUrl, text: ((a.textContent || "").replace(/\s+/g, " ")).trim().slice(0, 200) };
      }
      if (imgUrl) m.image = { url: imgUrl };
      post(m);
    };
    win.addEventListener("auxclick", onAux, true);
    win.addEventListener("contextmenu", onMenu, false);
    win.addEventListener("mouseover", onHoverOver, true);
    win.addEventListener("mouseout", onHoverOut, true);
  };
  var tries = 0;
  var boot = function() {
    if (win.nsh && win.nsh.postMessage) { install(); return; }
    if (++tries < 100 && win.setTimeout) win.setTimeout(boot, 50);
  };
  boot();
}

export const NAV_BRIDGE_SCRIPT = `(${installNavBridge.toString()})(window);`;

const NAV_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
// schemes that must never become a kumiko tab or an external open
const NAV_BLOCKED = new Set(["javascript", "data", "file", "blob", "vbscript", "filesystem", "about", "chrome", "chrome-extension"]);

// what kumiko does with an absolute url: web pages become tabs, other
// registered-app schemes go to the OS, anything else is dropped
export function classifyNavUrl(url: string): "tab" | "external" | "ignore" {
  const m = NAV_SCHEME.exec(url);
  if (!m) return "ignore";
  const scheme = m[1].toLowerCase();
  if (scheme === "http" || scheme === "https") return "tab";
  if (NAV_BLOCKED.has(scheme)) return "ignore";
  return "external";
}

// a url reported by the page becomes a safe absolute url or null. the page
// resolves hrefs itself; anything without a scheme or on the blocked list
// is refused here again — the bridge is the trust boundary
export function sanitizeNavUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  const m = NAV_SCHEME.exec(url);
  if (!m || NAV_BLOCKED.has(m[1].toLowerCase())) return null;
  return url;
}

export type ExternalOpener = (url: string) => Promise<unknown>;

function openExternal(url: string, opener: ExternalOpener = openUrl) {
  void opener(url).catch(() => {});
}

// one untrusted url reported by page content or the native webview. web urls
// become tabs of the source tab's group; external schemes go to the OS. the
// classification is repeated here even when the native side already filtered
// because both producers are ultimately page-triggered.
export function openNavUrl(raw: unknown, sourceTabId: string, opts: { background?: boolean } = {}): string | null {
  const url = sanitizeNavUrl(raw);
  if (!url) return null;
  if (classifyNavUrl(url) === "tab") return openUrlInNewTab(url, sourceTabId, opts);
  openExternalNavUrl(url);
  return null;
}

// the native externalNavigation event's entry point. the opener is injectable
// so real-machine harnesses can prove the flow without launching a mailer.
export function openExternalNavUrl(raw: unknown, opener: ExternalOpener = openUrl): boolean {
  const url = sanitizeNavUrl(raw);
  if (!url || classifyNavUrl(url) !== "external") return false;
  openExternal(url, opener);
  return true;
}

export function markdownLink(text: string, url: string): string {
  return `- [${text || url}](${url})`;
}

export type WebMenuActions = {
  downloadFile?: (url: string) => void;
};

function linkMenuItems(sourceTabId: string, url: string, text: string, actions: WebMenuActions): MenuItem[] {
  const external = classifyNavUrl(url) === "external";
  const items: MenuItem[] = [
    external
      ? { label: "Open Link", onSelect: () => openExternal(url) }
      : { label: "Open Link in New Tab", onSelect: () => { openUrlInNewTab(url, sourceTabId); } },
  ];
  if (!external) {
    items.push({ label: "Open Link in Background Tab", onSelect: () => { openUrlInNewTab(url, sourceTabId, { background: true }); } });
    const download = actions.downloadFile;
    if (download) items.push({ label: "Download Linked File", onSelect: () => download(url) });
  }
  items.push(
    { label: "Copy Link", onSelect: () => { void Clipboard.writeText(url); } },
    { label: "Copy Link as Markdown", onSelect: () => { void Clipboard.writeText(markdownLink(text, url)); } },
  );
  return items;
}

function imageMenuItems(sourceTabId: string, image: string, actions: WebMenuActions): MenuItem[] {
  const items: MenuItem[] = [
    { label: "Open Image in New Tab", onSelect: () => { openUrlInNewTab(image, sourceTabId); } },
  ];
  const download = actions.downloadFile;
  if (download) items.push({ label: "Save Image", onSelect: () => download(image) });
  items.push({ label: "Copy Image URL", onSelect: () => { void Clipboard.writeText(image); } });
  return items;
}

// the context menu's items for what the page reported; empty when neither a
// usable link nor a usable image came through
export function webMenuItems(sourceTabId: string, linkUrl: string | null, linkText: string, imageUrl: string | null, actions: WebMenuActions = {}): MenuItem[] {
  const items: MenuItem[] = [];
  const link = linkUrl ? sanitizeNavUrl(linkUrl) : null;
  const image = imageUrl ? sanitizeNavUrl(imageUrl) : null;
  if (link) items.push(...linkMenuItems(sourceTabId, link, linkText, actions));
  // only web images get the section: an external-scheme picture URL is not
  // something a tab or the OS opens meaningfully
  if (image && classifyNavUrl(image) === "tab") {
    if (items.length) items.push({ type: "separator" });
    items.push(...imageMenuItems(sourceTabId, image, actions));
  }
  return items;
}

// page postMessage payloads are strings that may or may not be JSON. all
// consumers share this non-throwing first step before looking at `type`.
export function parsePageMessage(data: string): any | null {
  try { return JSON.parse(data); } catch { return null; }
}

export type WebNavHooks = {
  // implemented by the viewport because only it owns the live WebViewRef
  retryErrorPage?: (nonce: unknown) => void;
  proceedInsecure?: (nonce: unknown) => void;
  // starts a download through the owning viewport's live webview
  downloadFile?: (url: string) => void;
  // session-only status text of the owning viewport; null clears it
  hover?: (url: string | null) => void;
};

// Error-page actions are commands to the owning viewport only. They are
// unforgeable without the per-error nonce embedded only in the generated error
// page; the viewport hooks exact-match and consume it before acting. Without
// that hook they are deliberately inert, so web content cannot use them as a
// general navigation or certificate-bypass primitive.
function routeErrorPageMessage(m: any, hooks: WebNavHooks): boolean {
  if (m?.type === "kumiko:retry-error-page") {
    hooks.retryErrorPage?.(m.nonce);
    return true;
  }
  if (m?.type === "kumiko:proceed-insecure") {
    hooks.proceedInsecure?.(m.nonce);
    return true;
  }
  return false;
}

// the hover report is display-only, but it is still page-controlled input:
// the same absolute-url sanitizer as navigation messages decides what may be shown
function routeHoverMessage(m: any, hooks: WebNavHooks): boolean {
  if (m?.type !== "kumiko:hover") return false;
  const raw = typeof m.url === "string" ? m.url : "";
  const url = raw ? sanitizeNavUrl(raw) : null;
  if (!raw || url) hooks.hover?.(url);
  return true;
}

function routeOpenMessage(sourceTabId: string, m: any): boolean {
  if (m?.type !== "kumiko:open-tab" && m?.type !== "kumiko:open-external") return false;
  openNavUrl(m.url, sourceTabId, { background: m.background === true });
  return true;
}

function routeContextMenuMessage(sourceTabId: string, m: any, hooks: WebNavHooks): boolean {
  if (m?.type !== "kumiko:context-menu") return false;
  const items = webMenuItems(
    sourceTabId,
    typeof m?.link?.url === "string" ? m.link.url : null,
    typeof m?.link?.text === "string" ? m.link.text : "",
    typeof m?.image?.url === "string" ? m.image.url : null,
    { downloadFile: hooks.downloadFile },
  );
  // no position: the menu opens at the pointer, where the right click was
  if (items.length) void Menu.popup(items);
  return true;
}

// one "kumiko:*" message from a viewport's webview. returns nothing; bad or
// unknown payloads are dropped silently
export function handleWebNavMessage(sourceTabId: string, m: any, hooks: WebNavHooks = {}) {
  if (routeErrorPageMessage(m, hooks)) return;
  if (routeHoverMessage(m, hooks)) return;
  if (routeOpenMessage(sourceTabId, m)) return;
  routeContextMenuMessage(sourceTabId, m, hooks);
}
