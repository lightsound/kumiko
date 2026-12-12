import { test, expect } from "nsh/test";
import {
  errorPageAllowsInsecure,
  errorPageDecision,
  errorPageHtml,
  errorPageInsecureTarget,
  errorPageReason,
  proceedInsecureErrorPageLoad,
  retryErrorPageLoad,
} from "./src/errorpage";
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


test("TLS certificate failures render a secondary proceed-anyway action", () => {
  const html = errorPageHtml({
    url: "https://selfsigned.example:8443/",
    message: "The certificate for this server is invalid.",
    domain: "NSURLErrorDomain",
    nsError: -1202,
  });
  expect(html.includes("Proceed anyway (unsafe)")).toBe(true);
  expect(html.includes("attackers could intercept or alter your connection")).toBe(true);
  expect(html.includes('window.nsh.postMessage(JSON.stringify({type:"kumiko:proceed-insecure"}))')).toBe(true);
  expect(html.includes("button.secondary")).toBe(true);

  const plainFailure = errorPageHtml({
    url: "https://down.example/",
    message: "Could not connect.",
    domain: "NSURLErrorDomain",
    nsError: -1004,
  });
  expect(plainFailure.includes("Proceed anyway (unsafe)")).toBe(false);
  expect(plainFailure.includes("kumiko:proceed-insecure")).toBe(false);
});

test("insecure exception targets match native host and port keying", () => {
  expect(errorPageAllowsInsecure("NSURLErrorDomain", -1200)).toBe(true);
  expect(errorPageAllowsInsecure("NSURLErrorDomain", -1202)).toBe(true);
  expect(errorPageAllowsInsecure("NSURLErrorDomain", -1022)).toBe(false);
  expect(errorPageInsecureTarget({ url: "https://EXAMPLE.com:8443/x", domain: "NSURLErrorDomain", nsError: -1202 })).toEqual({ host: "example.com", port: 8443 });
  expect(errorPageInsecureTarget({ url: "https://EXAMPLE.com:443/x", domain: "NSURLErrorDomain", nsError: -1202 })).toEqual({ host: "example.com" });
  expect(errorPageInsecureTarget({ url: "https://[::1]:8443/x", domain: "NSURLErrorDomain", nsError: -1202 })).toEqual({ host: "::1", port: 8443 });
  expect(errorPageInsecureTarget({ url: "http://example.com:8443/x", domain: "NSURLErrorDomain", nsError: -1202 })).toBe(null);
  expect(errorPageInsecureTarget({ url: "https://example.com:8443/x", domain: "NSURLErrorDomain", nsError: -1004 })).toBe(null);
  expect(errorPageInsecureTarget({ url: "not a url", domain: "NSURLErrorDomain", nsError: -1202 })).toBe(null);
});

test("error page command helpers guard missing state and command explicit failing-url loads", () => {
  const calls: unknown[] = [];
  const view = {
    load: (options: { src: string }) => calls.push(["load", options.src]),
    allowInsecure: (target: { host: string; port?: number }) => calls.push(["allow", target.host, target.port]),
  };
  const tlsError = {
    url: "https://example.com:8443/bad",
    domain: "NSURLErrorDomain",
    nsError: -1202,
  };
  expect(proceedInsecureErrorPageLoad(null, tlsError, "")).toBe(false);
  expect(proceedInsecureErrorPageLoad(view, null, "https://fallback.example/")).toBe(false);
  expect(proceedInsecureErrorPageLoad(view, { ...tlsError, nsError: -1004 }, "")).toBe(false);
  expect(calls).toEqual([]);
  expect(proceedInsecureErrorPageLoad(view, tlsError, "")).toBe(true);
  expect(calls).toEqual([
    ["allow", "example.com", 8443],
    ["load", "https://example.com:8443/bad"],
  ]);

  calls.length = 0;
  expect(retryErrorPageLoad(view, null, "https://fallback.example/")).toBe(false);
  expect(retryErrorPageLoad(view, { url: "" }, "https://fallback.example/")).toBe(true);
  expect(calls).toEqual([["load", "https://fallback.example/"]]);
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
