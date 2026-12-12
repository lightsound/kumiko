import { test, expect } from "nsh/test";
import { errorPageDecision, errorPageHtml, errorPageReason } from "./src/errorpage";
import { tabs, tabLoadErrors, setTabLoadError, updateTab, finalizeClosedTab } from "./src/store";

const failure = (over: Record<string, unknown> = {}) => ({
  message: "Could not connect to the server.",
  domain: "NSURLErrorDomain",
  nsError: -1004,
  url: "http://127.0.0.1:1/",
  provisional: true,
  ...over,
});

test("errorPageDecision accepts provisional and post-commit navigation failures", () => {
  expect(errorPageDecision(failure())).toBe(true);
  expect(errorPageDecision(failure({ provisional: false }))).toBe(true);
  expect(errorPageDecision(failure({ domain: "WebKitErrorDomain", nsError: 304 }))).toBe(true);
});

test("errorPageDecision rejects component errors and routine suppressed failures", () => {
  expect(errorPageDecision({ message: "The web content process terminated", code: "ERR_NSH_WEBVIEW_TERMINATED" })).toBe(false);
  expect(errorPageDecision({ message: "WebKit could not be loaded", code: "ERR_NSH_WEBVIEW_UNAVAILABLE" })).toBe(false);
  expect(errorPageDecision(failure({ nsError: -999 }))).toBe(false);
  expect(errorPageDecision(failure({ domain: "WebKitErrorDomain", nsError: 102 }))).toBe(false);
  expect(errorPageDecision(null)).toBe(false);
  expect(errorPageDecision({ message: "missing native fields" })).toBe(false);
});

test("errorPageReason maps common NSURLError codes", () => {
  expect(errorPageReason("NSURLErrorDomain", -1009)).toBe("You are not connected to the internet.");
  expect(errorPageReason("NSURLErrorDomain", -1003)).toBe("The server could not be found.");
  expect(errorPageReason("NSURLErrorDomain", -1006)).toBe("The server could not be found.");
  expect(errorPageReason("NSURLErrorDomain", -1004)).toBe("The server could not be reached.");
  expect(errorPageReason("NSURLErrorDomain", -1001)).toBe("The connection timed out.");
  expect(errorPageReason("NSURLErrorDomain", -1200)).toBe("The secure connection failed.");
  expect(errorPageReason("NSURLErrorDomain", -1202)).toBe("The secure connection failed.");
  expect(errorPageReason("NSURLErrorDomain", -1)).toBe("The page could not be loaded.");
  expect(errorPageReason("WebKitErrorDomain", 304)).toBe("The page could not be loaded.");
});

test("errorPageHtml is self-contained, escaped, dark-aware and posts retry", () => {
  const html = errorPageHtml({
    url: "https://bad.example/%22%3Cscript%3E",
    message: "bad <server> & \"quotes\"",
    domain: "NSURLErrorDomain",
    nsError: -1003,
  });
  expect(html.includes("<!doctype html>")).toBe(true);
  expect(html.includes("bad.example failed to load")).toBe(true);
  expect(html.includes("The server could not be found.")).toBe(true);
  expect(html.includes("bad &lt;server&gt; &amp; &quot;quotes&quot;")).toBe(true);
  expect(html.includes("prefers-color-scheme:dark")).toBe(true);
  expect(html.includes('window.nsh.postMessage(JSON.stringify({type:"kumiko:retry-error-page"}))')).toBe(true);
  expect(html.includes("<link")).toBe(false);
  expect(html.includes("<img")).toBe(false);
});

test("errorPageHtml falls back to the URL text when it cannot be parsed", () => {
  const html = errorPageHtml({
    url: "not a url <b>",
    message: "bad",
    domain: "NSURLErrorDomain",
    nsError: -1000,
  });
  expect(html.includes("not a url &lt;b&gt; failed to load")).toBe(true);
});

const errorEntity = (id: string) => ({
  id,
  url: "https://failed.example/",
  title: "failed",
  kind: "normal" as const,
  spaceId: "s1",
  sleeping: false,
  scrollY: 0,
  lastActiveAt: 1,
  order: 1,
  favicon: "",
});

const loadFailure = {
  url: "https://failed.example/",
  message: "Could not connect",
  domain: "NSURLErrorDomain",
  nsError: -1004,
  provisional: true,
};

test("tab load errors are session-only runtime state cleared by url changes", () => {
  tabs.set({ e1: errorEntity("e1") });
  tabLoadErrors.set({});
  setTabLoadError("missing", loadFailure);
  expect(tabLoadErrors().missing).toBe(undefined);
  setTabLoadError("e1", loadFailure);
  expect(tabLoadErrors().e1?.nsError).toBe(-1004);
  updateTab("e1", { title: "still failing" });
  expect(tabLoadErrors().e1?.nsError).toBe(-1004);
  updateTab("e1", { url: "https://replacement.example/" });
  expect(tabLoadErrors().e1).toBe(undefined);
});

test("finalizing a closed tab drops its load error", () => {
  tabs.set({ e1: errorEntity("e1") });
  tabLoadErrors.set({ e1: loadFailure });
  finalizeClosedTab("e1");
  expect(tabLoadErrors().e1).toBe(undefined);
  expect(tabs().e1).toBe(undefined);
});
