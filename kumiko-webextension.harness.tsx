// Focused real-macOS harness for the milestone-0 WKWebExtension adapter spike.
// It is driven by kumiko-webextension.test.sh, which starts a loopback fixture
// server and exports KUMIKO_WEBEXTENSION_TEST_FIXTURE before the app starts.
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import * as KumikoNative from "kumiko-native";
import { KumikoWebView, type KumikoWebViewNavigation, type KumikoWebViewRef } from "./src/panels/kumiko-webview";

type ExtensionsModule = {
  testStatus(): Promise<string>;
};

const Extensions = (KumikoNative as unknown as { Extensions?: ExtensionsModule }).Extensions;

const NORMAL_URL = "http://127.0.0.1:18081/extension";
const UNGRANTED_URL = "http://localhost.:18081/extension";

type PageProbe = {
  href?: string;
  title?: string;
  extRan?: string;
  response?: string;
  error?: string;
  ready?: string;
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
  tabProtocolConforms?: boolean;
  windowProtocolConforms?: boolean;
  controllerDelegateProtocolPresent?: boolean;
  signatures?: string[];
};

const status = signal("WEBEXT boot");
const details = signal("");
const webviewsVisible = signal(false);

let normalWeb: KumikoWebViewRef | null = null;
let privateWeb: KumikoWebViewRef | null = null;
let started = false;
const normalNavStates: KumikoWebViewNavigation[] = [];
const privateNavStates: KumikoWebViewNavigation[] = [];
const nativeErrors: string[] = [];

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

function maybeStart() {
  if (!normalWeb || !privateWeb || started) return;
  started = true;
  setTimeout(() => void run(), 100);
}

async function run() {
  try {
    const web = normalWeb;
    const incognito = privateWeb;
    assert(web && incognito, "webviews were not mounted");

    status.set("WEBEXT waiting-fixture");
    const initialNative = await waitForFixtureLoaded();
    validateNativeStatus(initialNative);

    status.set("WEBEXT navigating");
    incognito.load({ src: NORMAL_URL });
    web.load({ src: NORMAL_URL });

    let probe: PageProbe;
    try {
      probe = await evaluateUntil(
        web,
        "normal extension page probe",
        (value) => value.href === NORMAL_URL && value.ready === "complete" && (!!value.response || !!value.error),
      );
    } catch (error) {
      if (normalNavStates.length === 0) {
        throw new Error(`HEADLESS_NO_NAVIGATION: custom WKWebView did not start a real navigation; ${errorMessage(error)}`);
      }
      throw error;
    }

    assert(probe.extRan === "yes", `content script did not mark the page: ${JSON.stringify(probe)}`);
    assert(probe.title === "EXT:PAGE", `content script did not rewrite the title: ${JSON.stringify(probe)}`);
    assert(!probe.error, `runtime.sendMessage failed in the page: ${probe.error}`);
    assert(probe.response, `runtime.sendMessage returned no response: ${JSON.stringify(probe)}`);

    const response = JSON.parse(probe.response || "null") as any;
    assert(response && response.pong === true, `service worker did not answer ping/pong: ${probe.response}`);
    assert(response.message?.type === "kumiko-ping", `service worker received the wrong message: ${probe.response}`);
    assert(response.storageValue === "roundtrip", `storage.local round-trip failed: ${probe.response}`);
    assert(response.senderTabUrl === NORMAL_URL, `sender tab URL was not exposed: ${probe.response}`);
    assert(Array.isArray(response.tabs), `tabs.query did not return an array: ${probe.response}`);
    assert(response.tabs.length === 1, `tabs.query should return exactly the one registered normal tab: ${probe.response}`);
    const tab = response.tabs[0];
    assert(tab.url === NORMAL_URL, `tabs.query returned the wrong URL: ${JSON.stringify(tab)}`);
    assert(tab.index === 0, `tabs.query returned the wrong index: ${JSON.stringify(tab)}`);
    assert(tab.active === true, `tabs.query active is not true: ${JSON.stringify(tab)}`);
    assert(Array.isArray(response.activeTabs), `tabs.query({active:true}) did not return an array: ${probe.response}`);
    assert(response.activeTabs.length === 1, `tabs.query({active:true}) did not return the active tab: ${probe.response}`);
    assert(response.activeTabs[0].url === NORMAL_URL, `active query returned the wrong tab: ${probe.response}`);

    status.set("WEBEXT checking-negative-cases");
    web.load({ src: UNGRANTED_URL });
    const ungranted = await evaluateUntil(
      web,
      "ungranted host probe",
      (value) => value.href === UNGRANTED_URL && value.ready === "complete",
    );
    assert(ungranted.extRan !== "yes", `content script ran on ungranted host: ${JSON.stringify(ungranted)}`);
    assert(ungranted.title === "PAGE", `ungranted host title changed: ${JSON.stringify(ungranted)}`);

    const privateProbe = await evaluateUntil(
      incognito,
      "incognito probe",
      (value) => value.href === NORMAL_URL && value.ready === "complete",
    );
    assert(privateProbe.extRan !== "yes", `content script ran in incognito: ${JSON.stringify(privateProbe)}`);
    assert(privateProbe.title === "PAGE", `incognito title changed: ${JSON.stringify(privateProbe)}`);
    const privatePersistent = privateNavStates.at(-1)?.dataStorePersistent;
    assert(privatePersistent === false, `incognito data-store diagnostic missing or wrong: ${privatePersistent}`);

    const finalNative = await readNativeStatus();
    validateNativeStatus(finalNative);
    assert(finalNative.tabCount === 1, `registered tab count should be exactly one: ${finalNative.tabCount}`);
    assert(finalNative.activeTabCount === 1, `active adapter count should be exactly one: ${finalNative.activeTabCount}`);

    const evidence = {
      injection: {
        title: probe.title,
        extRan: probe.extRan,
      },
      runtimeMessage: {
        pong: response.pong,
        messageType: response.message?.type,
        senderTabUrl: response.senderTabUrl,
      },
      storageLocal: response.storageValue,
      tabsQuery: response.tabs,
      activeQuery: response.activeTabs,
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
        tabProtocolConforms: finalNative.tabProtocolConforms,
        windowProtocolConforms: finalNative.windowProtocolConforms,
        controllerDelegateProtocolPresent: finalNative.controllerDelegateProtocolPresent,
        signatures: finalNative.signatures,
      },
      prewarmAdopted: normalNavStates.find((state) => state.url === NORMAL_URL)?.prewarmAdopted ?? null,
      nativeErrors,
    };
    details.set(`WEBEXT DETAILS ${JSON.stringify(evidence)}`);
    status.set("WEBEXT PASS");
  } catch (error) {
    const message = oneLine(errorMessage(error));
    status.set(`WEBEXT FAIL ${message}`);
    details.set(`WEBEXT ERROR ${JSON.stringify({ message, normalNavStates, privateNavStates, nativeErrors })}`);
  }
}

function Harness() {
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff" }}>
      <View style={{ height: 48, padding: 4 }}>
        <Text testID="status">{status()}</Text>
        <Text testID="details" style={{ fontSize: 9 }}>{details()}</Text>
      </View>
      {webviewsVisible() && (
        <KumikoWebView
          testID="webextension-normal-web"
          style={{ flex: 1 }}
          ref={(node) => {
            normalWeb = node;
            maybeStart();
          }}
          onNavigationStateChange={(event) => normalNavStates.push({ ...event })}
          onError={(event) => nativeErrors.push(`normal:${event.message}`)}
        />
      )}
      {webviewsVisible() && (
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
      )}
    </View>
  );
}

mount(() => (
  <Window id="main" title="kumiko webextension milestone0 harness" defaultSize={{ width: 720, height: 480 }}>
    <Harness />
  </Window>
));
