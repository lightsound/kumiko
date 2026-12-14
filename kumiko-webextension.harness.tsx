// Focused real-macOS harness for milestone-1 WKWebExtension tab-model
// integration. It is driven by kumiko-webextension.test.sh, which starts a
// loopback fixture server and exports KUMIKO_WEBEXTENSION_TEST_FIXTURE before
// the app starts. The normal tabs are real production ViewportPanel instances
// over the real tab store; the harness keeps open background panels mounted so
// their webview components stay alive while production activation, ordering
// and close operations drive the native browser-model signals. Close must be
// imperatively committed before row removal because removal can orphan a
// native webview object before a simultaneous reactive prop update reaches it.
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import * as KumikoNative from "kumiko-native";
import { KumikoWebView, type KumikoWebViewNavigation, type KumikoWebViewRef } from "./src/panels/kumiko-webview";
import { ViewportPanel } from "./src/panels/viewport";
import {
  panelKey,
  spaces,
  tabs,
  type TabEntity,
} from "./src/state";
import { activateTab, closeTab, reorderRowsWithinSection } from "./src/store";
import { webRefs } from "./src/webrefs";
import { ensureMainBrowserWindow } from "./src/windows";

type ExtensionsModule = {
  testStatus(): Promise<string>;
};

const Extensions = (KumikoNative as unknown as { Extensions?: ExtensionsModule }).Extensions;

const ORIGIN = "http://127.0.0.1:18081";
const UNGRANTED_ORIGIN = "http://localhost.:18081";

type HarnessTabSpec = {
  id: string;
  order: number;
  path: string;
  initialTitle: string;
};

const TAB_SPECS: HarnessTabSpec[] = [
  { id: "webext-a", order: 1, path: "/extension/a", initialTitle: "ALPHA" },
  { id: "webext-b", order: 2, path: "/extension/b", initialTitle: "BETA" },
  { id: "webext-c", order: 3, path: "/extension/c", initialTitle: "GAMMA" },
];
const [TAB_A, TAB_B, TAB_C] = TAB_SPECS.map((spec) => spec.id);
const urlOf = (spec: HarnessTabSpec, path = spec.path) => `${ORIGIN}${path}`;
const ungrantedUrlOf = (spec: HarnessTabSpec) => `${UNGRANTED_ORIGIN}${spec.path}`;

type PageProbe = {
  href?: string;
  title?: string;
  extRan?: string;
  response?: string;
  probeResponse?: string;
  clearResponse?: string;
  error?: string;
  ready?: string;
};

type TabSummary = {
  id?: number;
  index?: number;
  url?: string;
  title?: string;
  active?: boolean;
  selected?: boolean;
  highlighted?: boolean;
  windowId?: number;
  status?: string;
};

type ExtensionEvent = {
  seq?: number;
  type?: string;
  tabId?: number;
  previousTabId?: number;
  windowId?: number;
  tabIds?: number[];
  tab?: TabSummary | null;
  changeInfo?: Record<string, unknown>;
  moveInfo?: { fromIndex?: number; toIndex?: number; windowId?: number };
  removeInfo?: { isWindowClosing?: boolean; windowId?: number };
};

type FixtureResponse = {
  pong?: boolean;
  probe?: boolean;
  cleared?: boolean;
  error?: string;
  message?: { type?: string; seq?: number; url?: string };
  senderTabUrl?: string | null;
  storageValue?: string | null;
  tabs?: TabSummary[];
  activeTabs?: TabSummary[];
  eventLog?: ExtensionEvent[];
  eventApiPresence?: Record<string, boolean>;
};

type NativeTabDiagnostic = {
  index?: number;
  orderKey?: number | null;
  registrationSequence?: number;
  browserActive?: boolean;
  active?: boolean;
  webAlive?: boolean;
};

type NativeStatus = {
  available?: boolean;
  phase?: string;
  detail?: string;
  controllerPersistent?: boolean;
  contextLoaded?: boolean;
  extensionLoaded?: boolean;
  permissions?: string[];
  matchPatterns?: string[];
  injectedContentForLoopback?: boolean;
  contextErrors?: string[];
  tabCount?: number;
  activeTabCount?: number;
  activeTabIndex?: number | null;
  tabs?: NativeTabDiagnostic[];
  tabProtocolConforms?: boolean;
  windowProtocolConforms?: boolean;
  controllerDelegateProtocolPresent?: boolean;
  signatures?: string[];
};

const status = signal("WEBEXT boot");
const details = signal("");
const webviewsVisible = signal(false);

let privateWeb: KumikoWebViewRef | null = null;
let started = false;
const privateNavStates: KumikoWebViewNavigation[] = [];
const nativeErrors: string[] = [];

function makeEntity(spec: HarnessTabSpec): TabEntity {
  return {
    id: spec.id,
    url: "",
    title: "",
    kind: "normal",
    spaceId: "s1",
    sleeping: false,
    scrollY: 0,
    lastActiveAt: spec.order,
    order: spec.order,
    favicon: "",
  };
}

function seedHarnessTabModel() {
  const main = ensureMainBrowserWindow();
  tabs.set(Object.fromEntries(TAB_SPECS.map((spec) => [spec.id, makeEntity(spec)])));
  spaces.set([{ id: "s1", name: "Main", icon: "🏠", arrangement: null }]);
  main.activeSpaceId.set("s1");
  main.layout.set({
    center: {
      type: "split",
      id: 1,
      axis: "horizontal",
      children: [
        {
          type: "tabs",
          id: 2,
          panels: TAB_SPECS.map((spec) => panelKey(spec.id)),
          activeIndex: 0,
        },
      ],
      sizes: [null],
    },
    left: { layout: null, size: 0, open: false },
    right: { layout: null, size: 0, open: false },
    bottom: { layout: null, size: 0, open: false },
  } as any);
  main.focusedGroupId.set(2);
  // Seed MRU through the production verb rather than by writing private model
  // state: when the active tab later closes, the store's honest fallback is A.
  activateTab(TAB_A, "main");
}

seedHarnessTabModel();
const harnessWindow = ensureMainBrowserWindow();
setTimeout(() => webviewsVisible.set(true), 250);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function probeScript(): string {
  return `(() => ({
    href: location.href,
    title: document.title,
    extRan: document.documentElement.dataset.extRan || "",
    response: document.documentElement.dataset.extResponse || "",
    probeResponse: document.documentElement.dataset.extProbeResponse || "",
    clearResponse: document.documentElement.dataset.extClearResponse || "",
    error: document.documentElement.dataset.extError || "",
    ready: document.readyState,
  }))()`;
}

async function evaluateUntil(
  web: KumikoWebViewRef,
  label: string,
  predicate: (probe: PageProbe) => boolean,
  timeoutMs = 20_000,
): Promise<PageProbe> {
  const deadline = Date.now() + timeoutMs;
  let last = "no evaluation completed";
  while (Date.now() < deadline) {
    try {
      const result = await web.evaluate(probeScript(), { timeout: 2_000 });
      const probe = (result.value || {}) as PageProbe;
      last = JSON.stringify(probe);
      if (predicate(probe)) return probe;
    } catch (error) {
      last = errorMessage(error);
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}: ${last}`);
}

async function readNativeStatus(): Promise<NativeStatus> {
  if (!Extensions) throw new Error("fixture diagnostics module is not registered");
  return JSON.parse(await Extensions.testStatus()) as NativeStatus;
}

async function waitForNativeState(
  label: string,
  predicate: (status: NativeStatus) => boolean,
  timeoutMs = 8_000,
): Promise<NativeStatus> {
  const deadline = Date.now() + timeoutMs;
  let last: NativeStatus = {};
  while (Date.now() < deadline) {
    try {
      last = await readNativeStatus();
      if (predicate(last)) return last;
    } catch (error) {
      last = { phase: "status-error", detail: errorMessage(error) };
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

async function waitForFixtureLoaded(): Promise<NativeStatus> {
  const deadline = Date.now() + 15_000;
  let last: NativeStatus = {};
  while (Date.now() < deadline) {
    try {
      last = await readNativeStatus();
      if (last.phase === "loaded") return last;
      if (last.phase === "error") {
        throw new Error(`fixture loading failed: ${last.detail || "unknown error"}`);
      }
    } catch (error) {
      last = { phase: "status-error", detail: errorMessage(error) };
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for fixture load: ${JSON.stringify(last)}`);
}

function validateNativeStatus(native: NativeStatus) {
  assert(native.available === true, "WKWebExtension is unavailable");
  assert(native.controllerPersistent === true, "extension controller is not persistent");
  assert(native.contextLoaded === true, "fixture context is not loaded");
  assert(native.extensionLoaded === true, "fixture extension object is not loaded");
  assert(native.permissions?.includes("storage"), `storage permission was not granted: ${native.permissions}`);
  assert(native.permissions?.includes("tabs"), `tabs permission was not granted: ${native.permissions}`);
  assert(
    native.matchPatterns?.includes("http://127.0.0.1/*"),
    `loopback match pattern was not granted: ${native.matchPatterns}`,
  );
  assert(native.injectedContentForLoopback === true, "WebKit does not report injected content for loopback");
  assert((native.contextErrors || []).length === 0, `fixture context errors: ${native.contextErrors}`);
  assert(native.tabProtocolConforms === true, "tab adapter does not conform to WKWebExtensionTab");
  assert(native.windowProtocolConforms === true, "window adapter does not conform to WKWebExtensionWindow");
  assert(
    native.controllerDelegateProtocolPresent === false,
    "WKWebExtensionControllerDelegate unexpectedly appeared as a runtime protocol; re-check duck-typing assumptions",
  );
  const signatures = native.signatures || [];
  assert(signatures.length >= 14, `incomplete signature report: ${signatures}`);
  const badSignatures = signatures.filter((line) => line.includes("actual=missing") || line.includes("match=false"));
  assert(badSignatures.length === 0, `adapter signature mismatch: ${badSignatures.join(" | ")}`);
}

function parseFixtureResponse(text: string | undefined, label: string): FixtureResponse {
  assert(text, `empty fixture response for ${label}`);
  const response = JSON.parse(text || "null") as FixtureResponse | null;
  assert(response, `invalid fixture response for ${label}: ${text}`);
  assert(!response.error, `fixture response for ${label} failed: ${response.error}`);
  return response;
}

function webFor(tabId: string): KumikoWebViewRef {
  const web = webRefs.get(tabId);
  assert(web, `webview ref is missing for ${tabId}`);
  return web;
}

async function waitForWebviews() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (TAB_SPECS.every((spec) => webRefs.has(spec.id)) && privateWeb) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for webview refs: ${JSON.stringify(TAB_SPECS.map((spec) => [spec.id, webRefs.has(spec.id)]))}`);
}

async function commandExtension(web: KumikoWebViewRef, kind: "probe" | "clear"): Promise<FixtureResponse> {
  const field: "probeResponse" | "clearResponse" = kind === "probe" ? "probeResponse" : "clearResponse";
  const eventName = kind === "probe" ? "kumiko-extension-probe" : "kumiko-extension-clear-events";
  let before = "";
  try {
    const result = await web.evaluate(probeScript(), { timeout: 2_000 });
    before = ((result.value || {}) as PageProbe)[field] || "";
  } catch {
    before = "";
  }
  await web.evaluate(`window.dispatchEvent(new Event(${JSON.stringify(eventName)})); true`, { timeout: 2_000 });
  const probe = await evaluateUntil(
    web,
    `${kind} command response`,
    (value) => !!value[field] && value[field] !== before,
    15_000,
  );
  assert(!probe.error, `extension command failed in the page: ${probe.error}`);
  return parseFixtureResponse(probe[field], kind);
}

async function probeUntil(
  web: KumikoWebViewRef,
  label: string,
  predicate: (response: FixtureResponse) => boolean,
  timeoutMs = 10_000,
): Promise<FixtureResponse> {
  const deadline = Date.now() + timeoutMs;
  let last = "no probe completed";
  while (Date.now() < deadline) {
    try {
      const response = await commandExtension(web, "probe");
      last = JSON.stringify({
        tabs: response.tabs,
        activeTabs: response.activeTabs,
        eventLog: response.eventLog,
        error: response.error,
      });
      if (predicate(response)) return response;
    } catch (error) {
      last = errorMessage(error);
    }
    await sleep(120);
  }
  throw new Error(`timed out waiting for ${label}: ${last}`);
}

async function clearEvents(web: KumikoWebViewRef, label: string) {
  const response = await commandExtension(web, "clear");
  assert(response.cleared === true, `event log was not cleared for ${label}: ${JSON.stringify(response)}`);
}

function orderedUrls(response: FixtureResponse): string[] {
  return (response.tabs || []).map((tab) => tab.url || "");
}

function tabForUrl(response: FixtureResponse, url: string): TabSummary {
  const tab = (response.tabs || []).find((candidate) => candidate.url === url);
  assert(tab, `missing extension tab for ${url}: ${JSON.stringify(response.tabs)}`);
  return tab;
}

function eventsOfType(response: FixtureResponse, type: string): ExtensionEvent[] {
  return (response.eventLog || []).filter((event) => event.type === type);
}

function assertOrderedTabs(response: FixtureResponse, expectedUrls: string[], label: string) {
  assert(
    JSON.stringify(orderedUrls(response)) === JSON.stringify(expectedUrls),
    `${label} tab order mismatch: ${JSON.stringify(orderedUrls(response))}`,
  );
  const indexes = (response.tabs || []).map((tab) => tab.index);
  assert(
    JSON.stringify(indexes) === JSON.stringify(expectedUrls.map((_, index) => index)),
    `${label} indexes are not live contiguous ordering: ${JSON.stringify(indexes)}`,
  );
}

function assertOnlyActive(response: FixtureResponse, url: string, label: string) {
  const activeInAll = (response.tabs || []).filter((tab) => tab.active === true);
  assert(activeInAll.length === 1, `${label}: expected exactly one active tab: ${JSON.stringify(response.tabs)}`);
  assert(activeInAll[0].url === url, `${label}: wrong active tab: ${JSON.stringify(activeInAll[0])}`);
  assert(activeInAll[0].selected === true, `${label}: active tab is not selected: ${JSON.stringify(activeInAll[0])}`);
  assert(activeInAll[0].highlighted === true, `${label}: active tab is not highlighted: ${JSON.stringify(activeInAll[0])}`);
  assert((response.activeTabs || []).length === 1, `${label}: active query count is wrong: ${JSON.stringify(response.activeTabs)}`);
  assert(response.activeTabs?.[0]?.url === url, `${label}: active query returned the wrong tab: ${JSON.stringify(response.activeTabs)}`);
}

function orderKeysClose(actual: Array<number | null | undefined>, expected: number[]): boolean {
  return actual.length === expected.length && actual.every((value, index) => typeof value === "number" && Math.abs(value - expected[index]) < 1e-9);
}

function assertNativeTabDiagnostics(native: NativeStatus, expectedOrderKeys: number[], activeIndex: number, label: string) {
  const diagnostics = native.tabs || [];
  assert(diagnostics.length === expectedOrderKeys.length, `${label}: native adapter count mismatch: ${JSON.stringify(diagnostics)}`);
  assert(
    orderKeysClose(diagnostics.map((tab) => tab.orderKey), expectedOrderKeys),
    `${label}: native order keys mismatch: ${JSON.stringify(diagnostics)}`,
  );
  assert(
    JSON.stringify(diagnostics.map((tab) => tab.index)) === JSON.stringify(expectedOrderKeys.map((_, index) => index)),
    `${label}: native positions mismatch: ${JSON.stringify(diagnostics)}`,
  );
  assert(diagnostics.every((tab) => tab.webAlive === true), `${label}: a native adapter lost its webview: ${JSON.stringify(diagnostics)}`);
  assert(diagnostics[activeIndex]?.active === true, `${label}: native active adapter mismatch: ${JSON.stringify(diagnostics)}`);
  assert(native.activeTabIndex === activeIndex, `${label}: native active index mismatch: ${native.activeTabIndex}`);
}

function relevantEvents(events: ExtensionEvent[]) {
  return events.map((event) => ({
    seq: event.seq,
    type: event.type,
    tabId: event.tabId,
    tab: event.tab ? { url: event.tab.url, index: event.tab.index, active: event.tab.active } : undefined,
    changeInfo: event.changeInfo,
    moveInfo: event.moveInfo,
    removeInfo: event.removeInfo,
    previousTabId: event.previousTabId,
    windowId: event.windowId,
    tabIds: event.tabIds,
  }));
}

function maybeStart() {
  if (!privateWeb || started) return;
  started = true;
  setTimeout(() => void run(), 100);
}

async function run() {
  try {
    status.set("WEBEXT waiting-fixture");
    const initialNative = await waitForFixtureLoaded();
    validateNativeStatus(initialNative);
    await waitForWebviews();
    const incognito = privateWeb;
    assert(incognito, "incognito webview was not mounted");

    status.set("WEBEXT navigating-initial-tabs");
    for (const spec of TAB_SPECS) {
      webFor(spec.id).load({ src: urlOf(spec) });
    }
    incognito.load({ src: urlOf(TAB_SPECS[0]) });

    const pingResponses = new Map<string, FixtureResponse>();
    for (const spec of TAB_SPECS) {
      const probe = await evaluateUntil(
        webFor(spec.id),
        `${spec.id} initial extension page probe`,
        (value) => value.href === urlOf(spec) && value.ready === "complete" && (!!value.response || !!value.error),
      );
      assert(probe.extRan === "yes", `content script did not mark ${spec.id}: ${JSON.stringify(probe)}`);
      assert(probe.title === `EXT:${spec.initialTitle}`, `content script did not rewrite ${spec.id}: ${JSON.stringify(probe)}`);
      assert(!probe.error, `runtime.sendMessage failed in ${spec.id}: ${probe.error}`);
      const ping = parseFixtureResponse(probe.response, `${spec.id} ping`);
      assert(ping.pong === true, `service worker did not answer ping/pong for ${spec.id}`);
      assert(ping.message?.type === "kumiko-ping", `service worker received the wrong message for ${spec.id}`);
      assert(ping.storageValue === "roundtrip", `storage.local round-trip failed for ${spec.id}`);
      assert(ping.senderTabUrl === urlOf(spec), `sender tab URL was wrong for ${spec.id}: ${ping.senderTabUrl}`);
      pingResponses.set(spec.id, ping);
    }

    status.set("WEBEXT querying-initial-tabs");
    const probeWeb = webFor(TAB_A);
    const expectedInitialUrls = TAB_SPECS.map((spec) => urlOf(spec));
    const initial = await probeUntil(
      probeWeb,
      "initial three-tab query",
      (response) =>
        (response.tabs || []).length === 3 &&
        expectedInitialUrls.every((url) => orderedUrls(response).includes(url)) &&
        (response.tabs || []).every((tab) => typeof tab.title === "string" && tab.title.startsWith("EXT:")),
    );
    assertOrderedTabs(initial, expectedInitialUrls, "initial");
    for (const spec of TAB_SPECS) {
      const tab = tabForUrl(initial, urlOf(spec));
      assert(tab.title === `EXT:${spec.initialTitle}`, `initial title mismatch for ${spec.id}: ${JSON.stringify(tab)}`);
    }
    assertOnlyActive(initial, urlOf(TAB_SPECS[0]), "initial");
    const tabIds = new Map<string, number>();
    for (const spec of TAB_SPECS) {
      const id = tabForUrl(initial, urlOf(spec)).id;
      assert(typeof id === "number", `extension id missing for ${spec.id}`);
      tabIds.set(spec.id, id);
    }
    assert(new Set(tabIds.values()).size === 3, `extension tab ids are not distinct: ${JSON.stringify([...tabIds])}`);
    const initialNativeState = await waitForNativeState(
      "initial native tab diagnostics",
      (native) => native.tabCount === 3 && native.activeTabCount === 1,
    );
    validateNativeStatus(initialNativeState);
    assertNativeTabDiagnostics(initialNativeState, [1, 2, 3], 0, "initial");

    status.set("WEBEXT activating-second-tab");
    await sleep(300);
    await clearEvents(probeWeb, "activation");
    activateTab(TAB_B, "main");
    const activation = await probeUntil(
      probeWeb,
      "activation moving to the second tab",
      (response) => response.activeTabs?.length === 1 && response.activeTabs[0].url === urlOf(TAB_SPECS[1]),
    );
    assertOrderedTabs(activation, expectedInitialUrls, "activation");
    assertOnlyActive(activation, urlOf(TAB_SPECS[1]), "activation");
    const activationEvents = eventsOfType(activation, "activated");
    assert(activationEvents.length === 1, `expected exactly one activation event: ${JSON.stringify(relevantEvents(activation.eventLog || []))}`);
    assert(activationEvents[0].tabId === tabIds.get(TAB_B), `activation event targeted the wrong tab: ${JSON.stringify(activationEvents)}`);
    assert(
      activationEvents[0].previousTabId === tabIds.get(TAB_A),
      `activation event did not carry the live previous tab: ${JSON.stringify(activationEvents)}`,
    );
    const activationNative = await waitForNativeState(
      "second-tab native activation",
      (native) => native.activeTabIndex === 1,
    );
    assertNativeTabDiagnostics(activationNative, [1, 2, 3], 1, "activation");

    status.set("WEBEXT checking-property-fidelity");
    const betaTwoUrl = urlOf(TAB_SPECS[1], "/extension/b2");
    await clearEvents(probeWeb, "property changes");
    webFor(TAB_B).load({ src: betaTwoUrl });
    const betaTwoProbe = await evaluateUntil(
      webFor(TAB_B),
      "second-tab navigated page probe",
      (value) => value.href === betaTwoUrl && value.ready === "complete" && (!!value.response || !!value.error),
    );
    assert(betaTwoProbe.extRan === "yes", `content script did not mark the navigated second tab: ${JSON.stringify(betaTwoProbe)}`);
    assert(betaTwoProbe.title === "EXT:BETA-TWO", `navigated second-tab title mismatch: ${JSON.stringify(betaTwoProbe)}`);
    assert(!betaTwoProbe.error, `runtime.sendMessage failed after second-tab navigation: ${betaTwoProbe.error}`);
    const propertyProbe = await probeUntil(
      probeWeb,
      "URL/title/loading events for the navigated tab",
      (response) =>
        eventsOfType(response, "updated").some((event) =>
          event.tabId === tabIds.get(TAB_B) &&
          (event.changeInfo?.url === betaTwoUrl || event.tab?.url === betaTwoUrl)
        ),
    );
    const updateEvents = eventsOfType(propertyProbe, "updated");
    assert(updateEvents.length > 0, "no tabs.onUpdated events were observed");
    assert(
      updateEvents.every((event) => event.tabId === tabIds.get(TAB_B)),
      `tabs.onUpdated leaked to another tab: ${JSON.stringify(relevantEvents(updateEvents))}`,
    );
    const statuses = new Set(updateEvents.map((event) => event.changeInfo?.status).filter(Boolean));
    assert(statuses.has("loading"), `loading transition missing from tabs.onUpdated: ${JSON.stringify(relevantEvents(updateEvents))}`);
    assert(statuses.has("complete"), `complete transition missing from tabs.onUpdated: ${JSON.stringify(relevantEvents(updateEvents))}`);
    assert(
      updateEvents.some((event) => event.changeInfo?.title === "EXT:BETA-TWO" || event.tab?.title === "EXT:BETA-TWO"),
      `title transition missing from tabs.onUpdated: ${JSON.stringify(relevantEvents(updateEvents))}`,
    );

    status.set("WEBEXT reordering-tabs");
    await clearEvents(probeWeb, "reorder");
    reorderRowsWithinSection([TAB_C], 0, "main");
    const expectedReorderedUrls = [urlOf(TAB_SPECS[2]), urlOf(TAB_SPECS[0]), betaTwoUrl];
    const reorderProbe = await probeUntil(
      probeWeb,
      "live index ordering after moving the third tab first",
      (response) => JSON.stringify(orderedUrls(response)) === JSON.stringify(expectedReorderedUrls),
    );
    assertOrderedTabs(reorderProbe, expectedReorderedUrls, "reorder");
    assertOnlyActive(reorderProbe, betaTwoUrl, "reorder");
    const moveEvents = eventsOfType(reorderProbe, "moved").filter((event) => event.tabId === tabIds.get(TAB_C));
    assert(moveEvents.length > 0, `tabs.onMoved was not observed for the reordered tab: ${JSON.stringify(relevantEvents(reorderProbe.eventLog || []))}`);
    const lastMove = moveEvents[moveEvents.length - 1];
    assert(lastMove.moveInfo?.fromIndex === 2, `reordered tab had the wrong old index: ${JSON.stringify(lastMove)}`);
    assert(lastMove.moveInfo?.toIndex === 0, `reordered tab had the wrong new index: ${JSON.stringify(lastMove)}`);
    const reorderNative = await waitForNativeState(
      "reordered native tab diagnostics",
      (native) => (native.tabs || []).length === 3 && native.tabs?.[0]?.orderKey !== 3,
    );
    assertNativeTabDiagnostics(reorderNative, [0.999, 1, 2], 2, "reorder");

    status.set("WEBEXT closing-active-tab");
    await clearEvents(probeWeb, "close");
    // closeTab is the production commit point. It imperatively signals the
    // native tab model before deleting the row because reactive unmount is
    // not a reliable close boundary for the possibly retained native object.
    closeTab(TAB_B);
    const expectedAfterCloseUrls = [urlOf(TAB_SPECS[2]), urlOf(TAB_SPECS[0])];
    const closeProbe = await probeUntil(
      probeWeb,
      "close lifecycle after closing the active tab",
      (response) =>
        (response.tabs || []).length === 2 &&
        !orderedUrls(response).includes(betaTwoUrl) &&
        response.activeTabs?.length === 1 &&
        response.activeTabs[0].url === urlOf(TAB_SPECS[0]),
    );
    assertOrderedTabs(closeProbe, expectedAfterCloseUrls, "close");
    assertOnlyActive(closeProbe, urlOf(TAB_SPECS[0]), "close");
    const removedEvents = eventsOfType(closeProbe, "removed");
    assert(removedEvents.length === 1, `expected exactly one removal event: ${JSON.stringify(relevantEvents(closeProbe.eventLog || []))}`);
    assert(removedEvents[0].tabId === tabIds.get(TAB_B), `removal event targeted the wrong tab: ${JSON.stringify(removedEvents)}`);
    assert(removedEvents[0].removeInfo?.isWindowClosing === false, `tab close was misreported as a window close: ${JSON.stringify(removedEvents[0])}`);
    const closeActivationEvents = eventsOfType(closeProbe, "activated");
    assert(closeActivationEvents.length === 1, `expected exactly one activation after close: ${JSON.stringify(relevantEvents(closeProbe.eventLog || []))}`);
    assert(closeActivationEvents[0].tabId === tabIds.get(TAB_A), `activation after close targeted the wrong tab: ${JSON.stringify(closeActivationEvents)}`);
    const closeNative = await waitForNativeState(
      "post-close native tab diagnostics",
      (native) => native.tabCount === 2 && native.activeTabCount === 1,
    );
    assertNativeTabDiagnostics(closeNative, [0.999, 1], 1, "close");

    status.set("WEBEXT checking-negative-cases");
    const privateProbe = await evaluateUntil(
      incognito,
      "incognito probe",
      (value) => value.href === urlOf(TAB_SPECS[0]) && value.ready === "complete",
    );
    assert(privateProbe.extRan !== "yes", `content script ran in incognito: ${JSON.stringify(privateProbe)}`);
    assert(privateProbe.title === TAB_SPECS[0].initialTitle, `incognito title changed: ${JSON.stringify(privateProbe)}`);
    const privatePersistent = privateNavStates.at(-1)?.dataStorePersistent;
    assert(privatePersistent === false, `incognito data-store diagnostic missing or wrong: ${privatePersistent}`);

    webFor(TAB_C).load({ src: ungrantedUrlOf(TAB_SPECS[2]) });
    const ungranted = await evaluateUntil(
      webFor(TAB_C),
      "ungranted host probe",
      (value) => value.href === ungrantedUrlOf(TAB_SPECS[2]) && value.ready === "complete",
    );
    assert(ungranted.extRan !== "yes", `content script ran on ungranted host: ${JSON.stringify(ungranted)}`);
    assert(ungranted.title === TAB_SPECS[2].initialTitle, `ungranted host title changed: ${JSON.stringify(ungranted)}`);

    const finalNative = await readNativeStatus();
    validateNativeStatus(finalNative);
    assert(finalNative.tabCount === 2, `registered tab count should be exactly two after the close: ${finalNative.tabCount}`);
    assert(finalNative.activeTabCount === 1, `active adapter count should be exactly one after the close: ${finalNative.activeTabCount}`);

    const evidence = {
      initial: {
        tabs: initial.tabs,
        activeTabs: initial.activeTabs,
        nativeTabs: initialNativeState.tabs,
        eventApiPresence: initial.eventApiPresence,
        pings: Object.fromEntries([...pingResponses.entries()].map(([id, response]) => [id, {
          pong: response.pong,
          senderTabUrl: response.senderTabUrl,
          storageValue: response.storageValue,
        }])),
      },
      activation: {
        activeTabs: activation.activeTabs,
        events: relevantEvents(activation.eventLog || []),
      },
      propertyChanges: {
        navigatedUrl: betaTwoUrl,
        events: relevantEvents(updateEvents),
      },
      reorder: {
        tabs: reorderProbe.tabs,
        events: relevantEvents(reorderProbe.eventLog || []),
        nativeTabs: reorderNative.tabs,
      },
      close: {
        tabs: closeProbe.tabs,
        activeTabs: closeProbe.activeTabs,
        events: relevantEvents(closeProbe.eventLog || []),
        nativeTabs: closeNative.tabs,
      },
      ungrantedHost: {
        href: ungranted.href,
        title: ungranted.title,
        extRan: ungranted.extRan || null,
      },
      incognito: {
        href: privateProbe.href,
        title: privateProbe.title,
        extRan: privateProbe.extRan || null,
        dataStorePersistent: privatePersistent,
      },
      native: {
        phase: finalNative.phase,
        controllerPersistent: finalNative.controllerPersistent,
        contextLoaded: finalNative.contextLoaded,
        permissions: finalNative.permissions,
        matchPatterns: finalNative.matchPatterns,
        injectedContentForLoopback: finalNative.injectedContentForLoopback,
        tabCount: finalNative.tabCount,
        activeTabCount: finalNative.activeTabCount,
        activeTabIndex: finalNative.activeTabIndex,
        tabProtocolConforms: finalNative.tabProtocolConforms,
        windowProtocolConforms: finalNative.windowProtocolConforms,
        controllerDelegateProtocolPresent: finalNative.controllerDelegateProtocolPresent,
        signatures: finalNative.signatures,
      },
      nativeErrors,
    };
    details.set(`WEBEXT DETAILS ${JSON.stringify(evidence)}`);
    status.set("WEBEXT PASS");
  } catch (error) {
    const message = oneLine(errorMessage(error));
    let nativeDebug: NativeStatus | { error: string } = {};
    try {
      nativeDebug = await readNativeStatus();
    } catch (nativeError) {
      nativeDebug = { error: errorMessage(nativeError) };
    }
    status.set(`WEBEXT FAIL ${message}`);
    details.set(`WEBEXT ERROR ${JSON.stringify({
      message,
      privateNavStates,
      nativeErrors,
      nativeDebug,
    })}`);
  }
}

function Harness() {
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff" }}>
      <View style={{ height: 48, padding: 4 }}>
        <Text testID="status">{status()}</Text>
        <Text testID="details" style={{ fontSize: 9 }}>{details()}</Text>
      </View>
      <If when={webviewsVisible()}>
        <View style={{ flex: 1, flexDirection: "row" }}>
          <Each
            of={TAB_SPECS.filter((spec) => !!tabs()[spec.id])}
            key={(spec) => spec.id}
          >
            {(spec) => (
              <View style={{ width: 226, height: 420 }}>
                <ViewportPanel tabId={spec().id} window={harnessWindow} />
              </View>
            )}
          </Each>
          <KumikoWebView
            testID="webextension-incognito-web"
            incognito
            style={{ width: 2, height: 2 }}
            ref={(node) => {
              privateWeb = node;
              maybeStart();
            }}
            onNavigationStateChange={(event) => privateNavStates.push({ ...event })}
            onError={(event) => nativeErrors.push(`incognito:${event.message}`)}
          />
        </View>
      </If>
    </View>
  );
}

mount(() => (
  <Window id="main" title="kumiko webextension milestone1 harness" defaultSize={{ width: 720, height: 480 }}>
    <Harness />
  </Window>
));
