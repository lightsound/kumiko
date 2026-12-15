// Focused real-macOS harness for the WKWebExtension tab-model (M1), the
// user-consented local-package lifecycle (M2), and the two-process restart
// persistence proof. The install phase preserves the complete M1+M2 lifecycle
// including uninstall, then installs a fresh v1 identity and writes a sentinel
// for the independent verification process to read back through startup load.
// It is driven by kumiko-webextension.test.sh, which starts a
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
import {
  installPackageFromPathFlow,
  setExtensionConsentPresenter,
  setExtensionEnabled,
  setExtensionUninstallConfirmer,
  uninstallExtensionFlow,
  updatePackageFromPathFlow,
  type ConsentPlan,
} from "./src/extensions";
import { webRefs } from "./src/webrefs";
import { ensureMainBrowserWindow } from "./src/windows";

type ExtensionRecordLike = {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  activeSlot: number;
  requiredPermissions: string[];
  requiredHostPatterns: string[];
  consentTimestamp: number;
  installedAt: number;
  updatedAt: number;
  treeHash: string;
  loadError?: string | null;
};

type ExtensionsModule = {
  testStatus(): Promise<string>;
  list(): Promise<ExtensionRecordLike[]>;
};

const Extensions = (KumikoNative as unknown as { Extensions?: ExtensionsModule }).Extensions;

const ORIGIN = "http://127.0.0.1:18081";
const UNGRANTED_ORIGIN = "http://localhost.:18081";
const PRODUCTION_UNSUPPORTED_APIS = ["browser.action", "browser.commands"];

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
  ext2Ran?: string;
  ext2Response?: string;
  ext2ProbeResponse?: string;
  ext2WriteResponse?: string;
  ext2Error?: string;
};

type SecondFixtureResponse = {
  probe?: boolean;
  marker?: string;
  storageValue?: string | null;
  runtimeId?: string | null;
  workerOrigin?: string | null;
  senderTabUrl?: string | null;
  written?: boolean;
  value?: string;
  apiTypes?: Record<string, string>;
  error?: string;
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

type NativeStoreDiagnostics = {
  root?: string;
  installs?: { id: string; slots: string[] }[];
  stagingEntries?: number;
  lastDataDeletion?: string | null;
  error?: string;
};

type NativeStatus = {
  available?: boolean;
  phase?: string;
  detail?: string;
  path?: string;
  controllerPersistent?: boolean;
  controllerIdentifier?: string;
  restartPhase?: string | null;
  restartExpectedSentinel?: string | null;
  unsupportedAPIs?: string[];
  unsupportedAPIsOverride?: boolean;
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
  loadedIds?: string[];
  pendingIds?: string[];
  store?: NativeStoreDiagnostics;
};

const status = signal("WEBEXT boot");
const details = signal("");
const sentinelLine = signal("");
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
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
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
    ext2Ran: document.documentElement.dataset.ext2Ran || "",
    ext2Response: document.documentElement.dataset.ext2Response || "",
    ext2ProbeResponse: document.documentElement.dataset.ext2ProbeResponse || "",
    ext2WriteResponse: document.documentElement.dataset.ext2WriteResponse || "",
    ext2Error: document.documentElement.dataset.ext2Error || "",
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
  if (native.unsupportedAPIsOverride !== true) {
    assert(
      JSON.stringify(native.unsupportedAPIs || []) === JSON.stringify(PRODUCTION_UNSUPPORTED_APIS),
      `production unsupported-API mask mismatch: ${JSON.stringify(native.unsupportedAPIs)}`,
    );
  }
}

function assertProductionApiMask(apiTypes: Record<string, string>, label: string, measurementOverride: boolean) {
  if (measurementOverride) return;
  for (const key of ["action", "commands"]) {
    assert(apiTypes[key] === "undefined", `${label}: browser.${key} is not masked: ${JSON.stringify(apiTypes)}`);
  }
  for (const key of ["runtime", "storage", "storageLocal", "tabs"]) {
    assert(apiTypes[key] === "object", `${label}: required extension API ${key} is missing: ${JSON.stringify(apiTypes)}`);
  }
  for (const key of ["runtimeGetURL", "storageLocalGet", "tabsCreate"]) {
    assert(apiTypes[key] === "function", `${label}: required extension API ${key} is missing: ${JSON.stringify(apiTypes)}`);
  }
}

function assertFixtureUnsupportedSurfaceDeclarations(plan: ConsentPlan, label: string) {
  assert(
    plan.unsupportedFeatures.includes("action buttons and popups") && plan.unsupportedFeatures.includes("extension commands"),
    `${label} unsupported surface declarations missing: ${JSON.stringify(plan.unsupportedFeatures)}`,
  );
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

async function commandSecondFixture(
  web: KumikoWebViewRef,
  kind: "probe" | "write",
  value?: string,
): Promise<SecondFixtureResponse> {
  const field: "ext2ProbeResponse" | "ext2WriteResponse" = kind === "probe" ? "ext2ProbeResponse" : "ext2WriteResponse";
  const eventName = kind === "probe" ? "kumiko-second-probe-event" : "kumiko-second-write-event";
  let before = "";
  try {
    const result = await web.evaluate(probeScript(), { timeout: 2_000 });
    before = ((result.value || {}) as PageProbe)[field] || "";
  } catch {
    before = "";
  }
  const detail = kind === "write" ? `, { detail: { value: ${JSON.stringify(value ?? "harness-written")} } }` : "";
  await web.evaluate(`window.dispatchEvent(new CustomEvent(${JSON.stringify(eventName)}${detail})); true`, { timeout: 2_000 });
  const probe = await evaluateUntil(
    web,
    `second fixture ${kind} response`,
    (entry) => !!entry[field] && entry[field] !== before,
    15_000,
  );
  assert(!probe.ext2Error, `second fixture command failed in the page: ${probe.ext2Error}`);
  const response = JSON.parse(probe[field] || "null") as SecondFixtureResponse | null;
  assert(response, `invalid second fixture response for ${kind}`);
  assert(!response.error, `second fixture response for ${kind} failed: ${response.error}`);
  return response;
}

async function navigateSecondPage(web: KumikoWebViewRef, path: string, expectInjected: "v1" | "v2" | "none"): Promise<PageProbe> {
  const url = `${ORIGIN}${path}`;
  web.load({ src: url });
  const probe = await evaluateUntil(
    web,
    `${path} navigation`,
    (entry) => entry.href === url && entry.ready === "complete" && (expectInjected === "none" || !!entry.ext2Ran),
    20_000,
  );
  if (expectInjected === "none") {
    assert(!probe.ext2Ran, `second fixture injected while disabled/uninstalled on ${path}: ${JSON.stringify(probe)}`);
  } else {
    assert(probe.ext2Ran === expectInjected, `second fixture marker mismatch on ${path}: ${JSON.stringify(probe)}`);
  }
  return probe;
}

async function readSecondLoadResponse(
  web: KumikoWebViewRef,
  url: string,
  expectedMarker: "v1" | "v2",
  label: string,
): Promise<SecondFixtureResponse> {
  const loaded = await evaluateUntil(
    web,
    label,
    (entry) => entry.href === url && (!!entry.ext2Response || !!entry.ext2Error),
    20_000,
  );
  assert(loaded.ext2Response, `second fixture load probe missing: ${JSON.stringify(loaded)}`);
  const response = JSON.parse(loaded.ext2Response || "null") as SecondFixtureResponse | null;
  assert(response && !response.error, `second fixture load probe failed: ${loaded.ext2Response}`);
  assert(response.marker === expectedMarker, `second fixture ${expectedMarker} marker mismatch: ${JSON.stringify(response)}`);
  return response;
}

function newRestartSentinel(): string {
  return `restart-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

// After the original lifecycle proof uninstalls its extension, install a
// fresh v1 copy solely as the restart handoff. The fresh random id makes the
// cross-process storage readback unambiguous: phase 2 cannot be observing a
// value left in the same process or in the uninstalled identity.
async function installFreshRestartRecord(
  secondV1Path: string,
  uninstalledId: string,
  consentPlans: ConsentPlan[],
): Promise<ExtensionRecordLike> {
  const planCount = consentPlans.length;
  await installPackageFromPathFlow(secondV1Path);
  assert(consentPlans.length === planCount + 1, `restart handoff install did not present consent: ${consentPlans.length}`);
  const records = await Extensions!.list();
  assert(records.length === 1, `restart handoff record count mismatch: ${JSON.stringify(records)}`);
  const record = records[0];
  assertRecordShape(record, "restart handoff install");
  assert(record.id !== uninstalledId, `restart handoff reused the uninstalled identity: ${record.id}`);
  assert(record.enabled === true, "restart handoff record is not enabled");
  assert(record.version === "1.0", `restart handoff version mismatch: ${record.version}`);
  assert(record.activeSlot === 1, `restart handoff slot mismatch: ${record.activeSlot}`);
  const installNative = await waitForNativeState(
    "restart handoff extension loaded",
    (native) => (native.loadedIds || []).includes(record.id),
    15_000,
  );
  const installs = storeInstalls(installNative);
  assert(installs.length === 1 && installs[0].id === record.id, `restart handoff package copy missing: ${JSON.stringify(installs)}`);
  assert(JSON.stringify(installs[0].slots) === JSON.stringify(["slot-1"]), `restart handoff slots mismatch: ${JSON.stringify(installs)}`);
  return record;
}

async function writeHandoffSentinel(web: KumikoWebViewRef, sentinel: string) {
  await navigateSecondPage(web, "/second/b", "v1");
  const loadResponse = await readSecondLoadResponse(web, `${ORIGIN}/second/b`, "v1", "restart handoff v1 load response");
  const write = await commandSecondFixture(web, "write", sentinel);
  assert(write.written === true && write.value === sentinel, `restart sentinel write failed: ${JSON.stringify(write)}`);
  const probe = await commandSecondFixture(web, "probe");
  assert(probe.storageValue === sentinel, `restart sentinel did not read back in phase 1: ${JSON.stringify(probe)}`);
  sentinelLine.set(`WEBEXT SENTINEL ${sentinel}`);
  return {
    origin: loadResponse.workerOrigin ?? null,
    runtimeId: loadResponse.runtimeId ?? null,
    storageReadback: probe.storageValue ?? null,
  };
}

async function installRestartHandoff(
  web: KumikoWebViewRef,
  secondV1Path: string,
  uninstalledId: string,
  consentPlans: ConsentPlan[],
) {
  status.set("WEBEXT restart-install");
  const record = await installFreshRestartRecord(secondV1Path, uninstalledId, consentPlans);
  const sentinel = newRestartSentinel();
  const proof = await writeHandoffSentinel(web, sentinel);
  return {
    id: record.id,
    activeSlot: record.activeSlot,
    version: record.version,
    sentinel,
    ...proof,
  };
}

function restartExpectedSentinel(firstNative: NativeStatus): string {
  const expectedSentinel = firstNative.restartExpectedSentinel;
  assert(typeof expectedSentinel === "string" && expectedSentinel.length > 0, "restart verification did not receive the phase-1 sentinel");
  assert(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(firstNative.controllerIdentifier || ""),
    `controller identifier is not a lowercase UUID: ${firstNative.controllerIdentifier}`,
  );
  return expectedSentinel;
}

async function readRestartRecord(): Promise<ExtensionRecordLike> {
  const initialRecords = await Extensions!.list();
  assert(initialRecords.length === 1, `restart verification record count mismatch: ${JSON.stringify(initialRecords)}`);
  const record = initialRecords[0];
  assertRecordShape(record, "restart verification");
  assert(record.enabled === true, `restart verification record is not enabled: ${JSON.stringify(record)}`);
  assert(record.version === "1.0", `restart verification version mismatch: ${record.version}`);
  assert(record.activeSlot === 1, `restart verification active slot mismatch: ${record.activeSlot}`);
  assert(!record.loadError, `restart verification record already carries a load error: ${record.loadError}`);
  return record;
}

async function waitForStartupRecord(record: ExtensionRecordLike): Promise<NativeStatus> {
  const startupNative = await waitForNativeState(
    "startup-loaded persisted extension",
    (native) => (native.loadedIds || []).includes(record.id),
    15_000,
  );
  assert(!(startupNative.pendingIds || []).includes(record.id), `startup load is still pending after loaded observation: ${JSON.stringify(startupNative.pendingIds)}`);
  const recordsAfterLoad = await Extensions!.list();
  assert(recordsAfterLoad.length === 1 && recordsAfterLoad[0].id === record.id, `restart verification record changed during startup: ${JSON.stringify(recordsAfterLoad)}`);
  assert(!recordsAfterLoad[0].loadError, `startup load recorded an error: ${recordsAfterLoad[0].loadError}`);
  return startupNative;
}

async function probeRestartedExtension(web: KumikoWebViewRef, record: ExtensionRecordLike, expectedSentinel: string) {
  await navigateSecondPage(web, "/second/a", "v1");
  const loadResponse = await readSecondLoadResponse(web, `${ORIGIN}/second/a`, "v1", "restart verification v1 load response");
  const expectedOrigin = `webkit-extension://${record.id}`;
  assert(loadResponse.workerOrigin === expectedOrigin, `restart origin mismatch: ${loadResponse.workerOrigin} vs ${expectedOrigin}`);
  assert(loadResponse.runtimeId === record.id, `restart runtime.id mismatch: ${loadResponse.runtimeId} vs ${record.id}`);
  const probe = await commandSecondFixture(web, "probe");
  assert(probe.storageValue === expectedSentinel, `cross-process sentinel mismatch: ${JSON.stringify({ expected: expectedSentinel, actual: probe.storageValue })}`);
  return { loadResponse, probe };
}

async function probeRestartIncognito(incognito: KumikoWebViewRef): Promise<PageProbe> {
  incognito.load({ src: `${ORIGIN}/second/a` });
  const privateProbe = await evaluateUntil(
    incognito,
    "restart incognito second-fixture probe",
    (value) => value.href === `${ORIGIN}/second/a` && value.ready === "complete",
  );
  assert(!privateProbe.ext2Ran, `second fixture content script ran in incognito after restart: ${JSON.stringify(privateProbe)}`);
  return privateProbe;
}

type RestartEvidenceInput = {
  record: ExtensionRecordLike;
  controllerIdentifier?: string;
  startupLoadedIds?: string[];
  expectedSentinel: string;
  storageReadback?: string | null;
  origin?: string | null;
  runtimeId?: string | null;
  incognitoExt2Ran?: string | null;
  stagingEntries?: number | null;
  unsupportedAPIs?: string[];
  apiTypes: Record<string, string>;
};

function restartEvidence(input: RestartEvidenceInput) {
  return {
    restartVerification: {
      record: {
        id: input.record.id,
        enabled: input.record.enabled,
        version: input.record.version,
        activeSlot: input.record.activeSlot,
      },
      controllerIdentifier: input.controllerIdentifier ?? null,
      startupLoadedIds: [...(input.startupLoadedIds || [])].sort(),
      injectionMarker: "v1",
      storageExpected: input.expectedSentinel,
      storageReadback: input.storageReadback ?? null,
      sentinelMatch: input.storageReadback === input.expectedSentinel,
      origin: input.origin ?? null,
      runtimeId: input.runtimeId ?? null,
      incognitoExt2Ran: input.incognitoExt2Ran || null,
      stagingEntriesAfterStartupSweep: input.stagingEntries,
      unsupportedAPIs: input.unsupportedAPIs || [],
      apiTypes: input.apiTypes,
    },
  };
}

// Phase 2 is deliberately verification-only: it never calls inspect, install,
// update, setEnabled or uninstall. The only lifecycle-independent proof is
// the startup path itself putting the persisted record id into loadedIds.
async function runRestartVerificationPhase(incognito: KumikoWebViewRef) {
  status.set("WEBEXT restart-verify-records");
  assert(Extensions, "production Extensions module is missing");
  const firstNative = await readNativeStatus();
  const expectedSentinel = restartExpectedSentinel(firstNative);
  const record = await readRestartRecord();

  status.set("WEBEXT restart-verify-startup-load");
  const startupNative = await waitForStartupRecord(record);

  status.set("WEBEXT restart-verify-injection-storage");
  const { loadResponse, probe } = await probeRestartedExtension(webFor(TAB_A), record, expectedSentinel);

  status.set("WEBEXT restart-verify-incognito");
  const privateProbe = await probeRestartIncognito(incognito);

  const finalNative = await readNativeStatus();
  assertProductionApiMask(probe.apiTypes || {}, "restart verification probe", finalNative.unsupportedAPIsOverride === true);
  assert(finalNative.store?.stagingEntries === 0, `startup sweep left staging entries: ${JSON.stringify(finalNative.store)}`);
  const evidence = restartEvidence({
    record,
    controllerIdentifier: firstNative.controllerIdentifier,
    startupLoadedIds: startupNative.loadedIds,
    expectedSentinel,
    storageReadback: probe.storageValue,
    origin: loadResponse.workerOrigin,
    runtimeId: loadResponse.runtimeId,
    incognitoExt2Ran: privateProbe.ext2Ran,
    stagingEntries: finalNative.store?.stagingEntries,
    unsupportedAPIs: finalNative.unsupportedAPIs,
    apiTypes: probe.apiTypes || {},
  });
  details.set(`WEBEXT DETAILS ${JSON.stringify(evidence)}`);
  status.set("WEBEXT PASS");
}

function assertRecordShape(record: ExtensionRecordLike | undefined, label: string): asserts record is ExtensionRecordLike {
  assert(record, `${label}: record missing`);
  assert(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(record.id), `${label}: id is not a lowercase UUID: ${record.id}`);
}

function storeInstalls(native: NativeStatus): { id: string; slots: string[] }[] {
  return native.store?.installs || [];
}

function maybeStart() {
  if (!privateWeb || started) return;
  started = true;
  setTimeout(() => void run(), 100);
}

// The milestone-2 lifecycle proof, extracted from `run` so neither function
// grows past readability: the same production action flow the panel drives,
// with only the two user-modal edges scripted — the consent decision
// (capturing the exact plan) and the destructive uninstall confirmation.
// Inspection, staging, validation, install/update/enable/disable/uninstall,
// WebKit loading and the store are all the real production path.
async function runLifecyclePhase(incognito: KumikoWebViewRef, fixtureNativePath: string, measurementOverride: boolean) {
  // ---------------- milestone-2 lifecycle proof ----------------
  // The same production action flow the panel drives, with only the two
  // user-modal edges scripted: the consent decision (capturing the exact
  // plan) and the destructive uninstall confirmation. Inspection, staging,
  // validation, install/update/enable/disable/uninstall, WebKit loading and
  // the store are all the real production path.
  status.set("WEBEXT lifecycle-cancel-consent");
  const fixtureDir = fixtureNativePath.replace(/\/webextension-mv3$/, "");
  assert(fixtureDir.endsWith("test-fixtures"), `unexpected fixture path for lifecycle fixtures: ${fixtureNativePath}`);
  const secondV1Path = `${fixtureDir}/webextension-mv3-second-v1`;
  const secondV2Path = `${fixtureDir}/webextension-mv3-second-v2`;
  assert(Extensions, "production Extensions module is missing");
  const listRecords = () => Extensions!.list();

  const consentPlans: ConsentPlan[] = [];
  const recordsDuringConsent: string[] = [];
  let consentDecision = false;
  setExtensionConsentPresenter(async (plan) => {
    consentPlans.push(plan);
    // no install/update may happen before the decision: capture what the
    // record list looks like in the middle of the consent presentation.
    const during = await listRecords();
    recordsDuringConsent.push(during.map((entry) => `${entry.id}:${entry.version}`).join(",") || "empty");
    return consentDecision;
  });
  const uninstallPrompts: string[] = [];
  let uninstallDecision = false;
  setExtensionUninstallConfirmer(async (name) => {
    uninstallPrompts.push(name);
    return uninstallDecision;
  });

  // cancel: no record, no package copy, nothing loaded, staging reclaimed
  consentDecision = false;
  await installPackageFromPathFlow(secondV1Path);
  assert(consentPlans.length === 1, `cancel inspect did not reach exactly one consent plan: ${consentPlans.length}`);
  const installPlan = consentPlans[0];
  assert(installPlan.kind === "install", `unexpected consent kind: ${installPlan.kind}`);
  assert(installPlan.name.includes("Kumiko Second Test Extension"), `consent name mismatch: ${installPlan.name}`);
  assert(installPlan.version === "1.0", `consent version mismatch: ${installPlan.version}`);
  assert(installPlan.requiredPermissions.includes("storage"), `consent permissions missing storage: ${installPlan.requiredPermissions}`);
  assert(
    installPlan.requiredHostPatterns.some((pattern) => pattern.includes("127.0.0.1") && pattern.includes("/second/")),
    `consent host patterns missing the content-script host access: ${JSON.stringify(installPlan.requiredHostPatterns)}`,
  );
  assertFixtureUnsupportedSurfaceDeclarations(installPlan, "install fixture");
  assert(recordsDuringConsent[0] === "empty", `an install happened before the consent decision: ${recordsDuringConsent[0]}`);
  assert((await listRecords()).length === 0, `cancel left an installed record: ${JSON.stringify(await listRecords())}`);
  const cancelNative = await readNativeStatus();
  assert(storeInstalls(cancelNative).length === 0, `cancel left a package copy behind: ${JSON.stringify(cancelNative.store)}`);
  assert((cancelNative.loadedIds || []).length === 0, `cancel left a loaded context: ${JSON.stringify(cancelNative.loadedIds)}`);
  assert((cancelNative.pendingIds || []).length === 0, `cancel left a pending load: ${JSON.stringify(cancelNative.pendingIds)}`);
  assert(cancelNative.store?.stagingEntries === 0, `cancelled inspection staging was not reclaimed: ${JSON.stringify(cancelNative.store)}`);

  // accept: installs, loads, and the record is a lowercase uuid in slot-1
  status.set("WEBEXT lifecycle-install");
  consentDecision = true;
  await installPackageFromPathFlow(secondV1Path);
  assert((consentPlans.length as number) === 2, `install did not present a second consent plan: ${consentPlans.length}`);
  const afterInstall = await listRecords();
  assert(afterInstall.length === 1, `install did not produce exactly one record: ${JSON.stringify(afterInstall)}`);
  const record = afterInstall[0];
  assertRecordShape(record, "install");
  assert(record.enabled === true, "installed record is not enabled");
  assert(record.version === "1.0", `installed record version mismatch: ${record.version}`);
  assert(record.activeSlot === 1, `installed record slot mismatch: ${record.activeSlot}`);
  assert(!record.loadError, `installed record carries a load error: ${record.loadError}`);
  const installNative = await waitForNativeState(
    "second extension loaded after install",
    (native) => (native.loadedIds || []).includes(record.id),
    15_000,
  );
  const installSlots = storeInstalls(installNative);
  assert(installSlots.length === 1 && installSlots[0].id === record.id, `package copy missing after install: ${JSON.stringify(installSlots)}`);
  assert(JSON.stringify(installSlots[0].slots) === JSON.stringify(["slot-1"]), `unexpected slots after install: ${JSON.stringify(installSlots)}`);

  // injection on the granted host/path, then a storage write to survive the update
  status.set("WEBEXT lifecycle-injection");
  const secondProbeWeb = webFor(TAB_A);
  await navigateSecondPage(secondProbeWeb, "/second/a", "v1");
  // the navigation probe returns at the content-script marker, but the
  // load-ping roundtrip rides a cold-starting service worker; the response
  // (or a rejection) gets its own wait before it is asserted
  const v1LoadResponse = await readSecondLoadResponse(
    secondProbeWeb,
    `${ORIGIN}/second/a`,
    "v1",
    "second fixture v1 load response",
  );
  const v1Origin = v1LoadResponse.workerOrigin || "";
  // a serialized origin has no trailing slash: it is scheme + host only;
  // the trailing slash belongs to the base URL path, not the origin
  assert(/^webkit-extension:\/\/[0-9a-f-]{36}$/.test(v1Origin), `unexpected extension origin shape: ${v1Origin}`);
  assert(v1Origin.includes(record.id), `extension origin does not derive from the stable record id: ${v1Origin} vs ${record.id}`);
  assertProductionApiMask(v1LoadResponse.apiTypes || {}, "second fixture v1 load", measurementOverride);
  const writeResponse = await commandSecondFixture(secondProbeWeb, "write", "survives-update");
  assert(writeResponse.written === true, `storage write failed: ${JSON.stringify(writeResponse)}`);

  // incognito stays inert even for a now-enabled second extension
  incognito.load({ src: `${ORIGIN}/second/a` });
  const privateSecond = await evaluateUntil(
    incognito,
    "incognito second-fixture probe",
    (value) => value.href === `${ORIGIN}/second/a` && value.ready === "complete",
  );
  assert(!privateSecond.ext2Ran, `second fixture content script ran in incognito: ${JSON.stringify(privateSecond)}`);

  // disable: no new injection; enable: injection returns
  status.set("WEBEXT lifecycle-disable-enable");
  await setExtensionEnabled(record.id, false);
  const afterDisable = await listRecords();
  assert(afterDisable[0]?.enabled === false, `disable did not persist: ${JSON.stringify(afterDisable)}`);
  await waitForNativeState("second extension unloaded after disable", (native) => !(native.loadedIds || []).includes(record.id));
  await navigateSecondPage(secondProbeWeb, "/second/b", "none");
  await setExtensionEnabled(record.id, true);
  await waitForNativeState("second extension reloaded after enable", (native) => (native.loadedIds || []).includes(record.id), 15_000);
  await navigateSecondPage(secondProbeWeb, "/second/c", "v1");

  // update: cancel keeps v1; accept replaces the package atomically under
  // the same stable id/origin, and extension storage survives
  status.set("WEBEXT lifecycle-update");
  consentDecision = false;
  await updatePackageFromPathFlow(record.id, secondV2Path);
  assert((consentPlans.length as number) === 3, `update cancel did not present a consent plan: ${consentPlans.length}`);
  const updatePlan = consentPlans[2];
  assert(updatePlan.kind === "update", `update consent kind mismatch: ${updatePlan.kind}`);
  assert(updatePlan.previousVersion === "1.0", `update consent did not carry the replaced version: ${updatePlan.previousVersion}`);
  assert(updatePlan.version === "2.0", `update consent version mismatch: ${updatePlan.version}`);
  assertFixtureUnsupportedSurfaceDeclarations(updatePlan, "update fixture");
  assert(recordsDuringConsent[2] === `${record.id}:1.0`, `the update mutated the record before consent: ${recordsDuringConsent[2]}`);
  const afterUpdateCancel = await listRecords();
  assert(afterUpdateCancel[0]?.version === "1.0", `cancelled update still changed the record: ${JSON.stringify(afterUpdateCancel)}`);
  consentDecision = true;
  await updatePackageFromPathFlow(record.id, secondV2Path);
  const afterUpdate = await listRecords();
  assert(afterUpdate.length === 1, `update produced the wrong record count: ${JSON.stringify(afterUpdate)}`);
  const updated = afterUpdate[0];
  assert(updated.id === record.id, `update changed the stable id: ${updated.id} vs ${record.id}`);
  assert(updated.version === "2.0", `update did not move to v2: ${updated.version}`);
  assert(updated.activeSlot === 2, `update did not move to the next slot: ${updated.activeSlot}`);
  assert(updated.installedAt === record.installedAt, `update rewrote the install time: ${updated.installedAt} vs ${record.installedAt}`);
  assert(updated.updatedAt >= record.updatedAt, `update did not advance the update time: ${updated.updatedAt} vs ${record.updatedAt}`);
  assert(updated.treeHash !== record.treeHash, `update did not change the package tree hash: ${updated.treeHash}`);
  const updateNative = await waitForNativeState(
    "updated extension package slots",
    (native) => {
      const installs = storeInstalls(native);
      return installs.length === 1 && installs[0].id === record.id && JSON.stringify(installs[0].slots) === JSON.stringify(["slot-2"]);
    },
    10_000,
  );
  assert((updateNative.loadedIds || []).includes(record.id), `updated extension is not loaded: ${JSON.stringify(updateNative.loadedIds)}`);
  await navigateSecondPage(secondProbeWeb, "/second/d", "v2");
  const v2Probe = await commandSecondFixture(secondProbeWeb, "probe");
  assert(v2Probe.marker === "v2", `updated package bytes are not the active ones: ${JSON.stringify(v2Probe)}`);
  assert(v2Probe.storageValue === "survives-update", `extension storage did not survive the update: ${JSON.stringify(v2Probe)}`);
  assert(v2Probe.workerOrigin === v1Origin, `extension origin changed across update: ${v2Probe.workerOrigin} vs ${v1Origin}`);
  assertProductionApiMask(v2Probe.apiTypes || {}, "second fixture v2 probe", measurementOverride);

  // uninstall: cancel keeps everything; confirm removes record, package
  // copy, loaded context and WebKit data (native evidence string)
  status.set("WEBEXT lifecycle-uninstall");
  uninstallDecision = false;
  await uninstallExtensionFlow(record.id);
  assert(uninstallPrompts.length === 1, `uninstall cancel did not prompt: ${uninstallPrompts.length}`);
  assert((await listRecords()).length === 1, "cancelled uninstall removed the record");
  uninstallDecision = true;
  await uninstallExtensionFlow(record.id);
  assert((uninstallPrompts.length as number) === 2, `uninstall confirm did not prompt again: ${uninstallPrompts.length}`);
  assert((await listRecords()).length === 0, `uninstall left a record: ${JSON.stringify(await listRecords())}`);
  const uninstallNative = await waitForNativeState(
    "uninstall evidence",
    (native) => storeInstalls(native).length === 0 && !(native.loadedIds || []).includes(record.id),
    10_000,
  );
  assert(
    typeof uninstallNative.store?.lastDataDeletion === "string" && uninstallNative.store.lastDataDeletion.length > 0,
    `WebKit data deletion evidence missing after uninstall: ${JSON.stringify(uninstallNative.store)}`,
  );
  await navigateSecondPage(secondProbeWeb, "/second/a", "none");
  const restart = await installRestartHandoff(secondProbeWeb, secondV1Path, record.id, consentPlans);
  return {
    consentPlanCount: consentPlans.length,
    restart,
    installPlan: {
      name: installPlan.name,
      version: installPlan.version,
      requiredPermissions: installPlan.requiredPermissions,
      requiredHostPatterns: installPlan.requiredHostPatterns,
      optionalPermissions: installPlan.optionalPermissions,
      optionalHostPatterns: installPlan.optionalHostPatterns,
    },
    recordsDuringConsent,
    install: {
      id: record.id,
      activeSlot: record.activeSlot,
      treeHash: record.treeHash,
      origin: v1Origin,
      runtimeId: v1LoadResponse.runtimeId ?? null,
    },
    update: {
      activeSlot: updated.activeSlot,
      version: updated.version,
      treeHash: updated.treeHash,
      storageAfterUpdate: v2Probe.storageValue,
      originAfterUpdate: v2Probe.workerOrigin,
    },
    uninstall: {
      prompts: uninstallPrompts.length,
      dataDeletion: uninstallNative.store?.lastDataDeletion ?? null,
      installsAfter: storeInstalls(uninstallNative),
    },
  };
}

function loadInitialTabs(incognito: KumikoWebViewRef) {
  for (const spec of TAB_SPECS) {
    webFor(spec.id).load({ src: urlOf(spec) });
  }
  incognito.load({ src: urlOf(TAB_SPECS[0]) });
}

async function runRestartVerificationIfRequested(
  configured: Record<string, unknown>,
  incognito: KumikoWebViewRef,
): Promise<boolean> {
  const restartPhase = typeof configured.restartPhase === "string" ? configured.restartPhase : "install";
  assert(
    restartPhase === "install" || restartPhase === "verify",
    `unknown WKWebExtension restart phase: ${restartPhase}`,
  );
  if (restartPhase !== "verify") return false;
  await runRestartVerificationPhase(incognito);
  return true;
}

async function run() {
  try {
    status.set("WEBEXT waiting-fixture");
    // The module is registered in every build now, so presence cannot
    // discriminate fixture mode: production-mode test_status is only the
    // minimal harmless shape, while fixture mode always carries a `phase`.
    const configured = JSON.parse(await Extensions!.testStatus()) as Record<string, unknown>;
    if (!("phase" in configured)) {
      status.set("WEBEXT SKIP: fixture environment is not configured");
      return;
    }
    const initialNative = await waitForFixtureLoaded();
    validateNativeStatus(initialNative);
    await waitForWebviews();
    const incognito = privateWeb;
    assert(incognito, "incognito webview was not mounted");

    if (await runRestartVerificationIfRequested(configured, incognito)) return;

    status.set("WEBEXT navigating-initial-tabs");
    loadInitialTabs(incognito);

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

    // ---------------- milestone-2 lifecycle proof ----------------
    const lifecycleEvidence = await runLifecyclePhase(incognito, finalNative.path || "", finalNative.unsupportedAPIsOverride === true);

    const evidence = {
      lifecycle: lifecycleEvidence,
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
        <Text testID="restart-sentinel">{sentinelLine()}</Text>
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
