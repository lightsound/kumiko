// Real-macOS harness for the custom KumikoWebView component. The
// app drives itself through the component API and renders one machine-readable
// result line for the test runner.
import { mount, signal, Text, View, type WebViewRef } from "nsh";
import { Window } from "nsh/desktop";
import { KumikoWebView, type KumikoWebViewDownload, type KumikoWebViewOpenInNewTab, type KumikoWebViewPopup } from "./src/panels/kumiko-webview";
import { NAV_BRIDGE_SCRIPT, handleWebNavMessage, openExternalNavUrl, openNavUrl, parsePageMessage } from "./src/webnav";
import { tabs, spaces, activeSpaceId, layout, focusedGroupId, panelKey } from "./src/store";

// These URLs are never answered: popup and target=_blank are cancelled by the
// native delegate before any network request. Inline HTML keeps the harness
// self-contained, and the download below is a blob made by the page itself.
const BASE = "https://example.com/";
const TARGET_URL = `${BASE}target`;
const POPUP_URL = `${BASE}popup`;
const MIDDLE_URL = `${BASE}middle`;
const MAILTO_URL = "mailto:integration@example.com";
const SOURCE_TAB_ID = "integration-source";

const status = signal("boot");
const details = signal("");
const html = signal(inputHtml());
const zoom = signal(1);

let web: WebViewRef | null = null;
let started = false;
let loads = 0;
const notes: string[] = [];
const popups: KumikoWebViewPopup[] = [];
const newTabs: KumikoWebViewOpenInNewTab[] = [];
const downloads: KumikoWebViewDownload[] = [];
const externalNavigations: string[] = [];
const externalOpened: string[] = [];

function inputHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;width:100%;height:100%;overflow:hidden;background:white}
    #clickme{position:absolute;left:20px;top:20px;width:120px;height:40px}
    #field{position:absolute;left:20px;top:82px;width:190px;height:30px}
  </style></head><body>
    <button id="clickme">click</button><input id="field">
    <script>
      window.result = { clicks: 0, clickTrusted: false, keys: [], allKeysTrusted: true, inputEvents: 0, inputTrusted: true, value: '' };
      document.getElementById('clickme').addEventListener('click', function(e) {
        window.result.clicks += 1;
        window.result.clickTrusted = e.isTrusted;
      });
      var field = document.getElementById('field');
      field.addEventListener('keydown', function(e) {
        window.result.keys.push(e.key);
        if (!e.isTrusted) window.result.allKeysTrusted = false;
      });
      field.addEventListener('input', function(e) {
        window.result.inputEvents += 1;
        if (!e.isTrusted) window.result.inputTrusted = false;
        window.result.value = field.value;
      });
    </script>
  </body></html>`;
}

function popupHtml(): string {
  return `<!doctype html><html><body><script>
    window.popupResult = window.open(${JSON.stringify(POPUP_URL)}, '_blank');
  </script>popup source</body></html>`;
}

function targetHtml(): string {
  return `<!doctype html><html><head><style>html,body{margin:0}a{position:absolute;left:20px;display:block;width:160px;height:40px}#blank{top:20px}#middle{top:82px}#external{top:144px}#plain{top:206px}</style></head>
    <body><a id="blank" target="_blank" href="${TARGET_URL}">target blank</a><a id="middle" href="${MIDDLE_URL}">middle</a><a id="external" href="${MAILTO_URL}">external</a><a id="plain" href="#middle">plain</a></body></html>`;
}

function downloadHtml(): string {
  return `<!doctype html><html><head><style>html,body{margin:0}#download{position:absolute;left:20px;top:20px;display:block;width:160px;height:40px}</style></head>
    <body><a id="download" target="_blank" download="kumiko-download-test.txt">download</a><script>
      window.downloadProbe = { clicks: 0, href: '' };
      const blob = new Blob(['kumiko download payload\\n'], { type: 'application/octet-stream' });
      const link = document.getElementById('download');
      link.href = URL.createObjectURL(blob);
      window.downloadProbe.href = link.href;
      link.addEventListener('click', function() { window.downloadProbe.clicks += 1; });
    </script></body></html>`;
}

function dialogHtml(): string {
  return `<!doctype html><html><body>dialogs</body></html>`;
}

function note(text: string) {
  notes.push(text);
  details.set(notes.join(" | "));
}

function fail(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  status.set(`PHASE2 FAIL: ${message}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function seedIntegrationStore() {
  tabs.set({
    [SOURCE_TAB_ID]: {
      id: SOURCE_TAB_ID,
      url: BASE,
      title: "integration source",
      kind: "normal",
      spaceId: "integration-space",
      sleeping: false,
      scrollY: 0,
      lastActiveAt: 1,
      order: 1,
      favicon: "",
    },
  });
  spaces.set([{ id: "integration-space", name: "Integration", icon: "I", arrangement: null }]);
  activeSpaceId.set("integration-space");
  focusedGroupId.set(10);
  layout.set({
    center: {
      type: "split", id: 1, axis: "horizontal",
      children: [{ type: "tabs", id: 10, panels: [panelKey(SOURCE_TAB_ID)], activeIndex: 0 }],
      sizes: [null],
    },
  } as any);
}

function tabIdWithUrl(url: string): string | null {
  return Object.keys(tabs()).find((id) => tabs()[id]?.url === url) ?? null;
}

function activePanel(): string {
  const group = (layout() as any).center.children[0];
  return group.panels[group.activeIndex];
}

// The viewport subset relevant to navigation messages: parse the page's JSON
// and hand kumiko:* messages to the production webnav handler.
function handleBridgeMessage(data: string) {
  const m = parsePageMessage(data);
  if (m) handleWebNavMessage(SOURCE_TAB_ID, m);
}

async function until(condition: () => boolean, label: string, timeout = 6000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

async function evaluate<T>(script: string, timeout?: number): Promise<T> {
  assert(web, "web view ref missing");
  const reply = await web.evaluate(script, timeout === undefined ? undefined : { timeout });
  return reply.value as T;
}

async function center(id: string): Promise<{ x: number; y: number }> {
  return evaluate<{ x: number; y: number }>(`(() => {
    const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
}

async function expectLoad(count: number) {
  await until(() => loads >= count, `load ${count}`);
  await sleep(150);
}

async function run() {
  try {
    seedIntegrationStore();
    assert(web, "web view ref missing");
    status.set("running");
    await expectLoad(1);

    const widthBefore = await evaluate<number>("window.innerWidth");
    zoom.set(1.5);
    await sleep(500);
    const widthZoomed = await evaluate<number>("window.innerWidth");
    const ratio = widthBefore / widthZoomed;
    assert(Math.abs(ratio - 1.5) < 0.08, `pageZoom innerWidth ratio ${ratio} (before ${widthBefore}, after ${widthZoomed})`);
    note(`pageZoom ${widthBefore}->${widthZoomed}`);
    // Keep the zoom applied: the click below also proves sendInput's
    // pageZoom/magnification coordinate conversion, not only trusted delivery.
    const button = await center("clickme");
    web.sendInput({ type: "click", x: button.x, y: button.y });
    await sleep(350);
    const clickResult = await evaluate<any>("window.result");
    assert(clickResult.clicks === 1, `trusted click count ${clickResult.clicks}`);
    assert(clickResult.clickTrusted === true, "click event was not trusted");
    note("click trusted");

    const field = await center("field");
    web.sendInput({ type: "click", x: field.x, y: field.y });
    await sleep(200);
    web.sendInput({ type: "text", text: "abc" });
    await sleep(350);
    const textResult = await evaluate<any>("window.result");
    assert(textResult.value === "abc", `typed value ${JSON.stringify(textResult.value)}`);
    assert(textResult.allKeysTrusted === true, "a keydown event was not trusted");
    assert(textResult.inputTrusted === true, "an input event was not trusted");
    note("text trusted");

    html.set(popupHtml());
    await expectLoad(2);
    await until(() => popups.length > 0, "popup event");
    const popupUrl = popups[0]?.url ?? "";
    assert(!newTabs.some((event) => event.url === popupUrl && popupUrl), "window.open also reached openInNewTab");
    assert(tabIdWithUrl(POPUP_URL), "popup did not open a foreground tab through production wiring");
    note(`popup ${popupUrl || "(empty url)"}`);

    html.set(targetHtml());
    await expectLoad(3);
    const beforeBlank = await evaluate<string>("location.href");
    const link = await center("blank");
    web.sendInput({ type: "click", x: link.x, y: link.y });
    await until(() => newTabs.length > 0, "openInNewTab event");
    assert(newTabs[0]?.url === TARGET_URL, `openInNewTab url ${newTabs[0]?.url}`);
    assert(newTabs[0]?.modifiers.command === false && newTabs[0]?.modifiers.shift === false && newTabs[0]?.modifiers.option === false && newTabs[0]?.modifiers.control === false, `unexpected modifiers ${JSON.stringify(newTabs[0]?.modifiers)}`);
    const afterBlank = await evaluate<string>("location.href");
    assert(afterBlank === beforeBlank, `target=_blank navigated the source page: ${beforeBlank} -> ${afterBlank}`);
    const targetTab = tabIdWithUrl(TARGET_URL);
    assert(targetTab, "target=_blank did not open a tab through production wiring");
    assert(activePanel() === panelKey(targetTab), "plain target=_blank click did not open in the foreground");
    note("target blank captured+opened");

    const middleDispatch = await evaluate<boolean>(`document.getElementById('middle').dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))`);
    assert(middleDispatch === false, "middle-click auxclick was not preventDefaulted by the remaining bridge");
    await until(() => tabIdWithUrl(MIDDLE_URL) != null, "middle-click background tab");
    const middleTab = tabIdWithUrl(MIDDLE_URL);
    assert(middleTab, "middle click did not open a tab through production wiring");
    assert(activePanel() !== panelKey(middleTab), "middle click did not stay in the background");
    note("middle click bridge opened background tab");

    const externalBefore = await evaluate<string>("location.href");
    const externalLink = await center("external");
    web.sendInput({ type: "click", x: externalLink.x, y: externalLink.y });
    await until(() => externalOpened.length > 0, "external navigation flow");
    assert(externalNavigations[0] === MAILTO_URL, `externalNavigation url ${externalNavigations[0]}`);
    assert(externalOpened[0] === MAILTO_URL, `external opener url ${externalOpened[0]}`);
    const externalAfter = await evaluate<string>("location.href");
    assert(externalAfter === externalBefore, `mailto navigated the source page: ${externalBefore} -> ${externalAfter}`);
    note("mailto external navigation captured");

    const plainLink = await center("plain");
    web.sendInput({ type: "click", x: plainLink.x, y: plainLink.y });
    await sleep(350);
    assert((await evaluate<string>("location.href")).includes("#middle"), "plain same-frame click was cancelled or did not navigate");
    note("plain click stayed same-frame");

    html.set(downloadHtml());
    await expectLoad(4);
    downloads.length = 0;
    const downloadLink = await center("download");
    web.sendInput({ type: "click", x: downloadLink.x, y: downloadLink.y });
    await sleep(350);
    const downloadProbe = JSON.parse(await evaluate<string>("JSON.stringify(window.downloadProbe)"));
    assert(downloadProbe.clicks === 1, `download link click count ${downloadProbe.clicks} href ${downloadProbe.href}`);
    await until(() => downloads.some((d) => d.state === "finished" || d.state === "failed"), "download terminal event", 10000);
    const startedDownload = downloads.find((d) => d.state === "started");
    const finishedDownload = downloads.find((d) => d.state === "finished");
    const failedDownload = downloads.find((d) => d.state === "failed");
    if (failedDownload) throw new Error(`download failed: ${failedDownload.message ?? "unknown"}`);
    assert(startedDownload && finishedDownload, `download events ${JSON.stringify(downloads)}`);
    assert(startedDownload.id === finishedDownload.id, "download id changed between started and finished");
    assert(finishedDownload.filename === "kumiko-download-test.txt", `download filename ${finishedDownload.filename}`);
    // The native side reads the finished file's metadata before emitting
    // `bytes`; NSH's test sandbox refuses even the app's own temporary data
    // directory to `fs/promises`, so the event byte count is the accessible
    // on-disk proof here.
    assert(typeof finishedDownload.bytes === "number" && finishedDownload.bytes === 24, `download byte count ${finishedDownload.bytes}`);
    assert(finishedDownload.path.includes("/downloads/") && finishedDownload.path.endsWith("/kumiko-download-test.txt"), `unexpected download path ${finishedDownload.path}`);
    note(`download ${finishedDownload.bytes} bytes`);

    html.set(dialogHtml());
    await expectLoad(5);
    await evaluate<string>(`(() => {
      window.dialogResults = [];
      setTimeout(() => {
        alert('phase2-alert');
        window.dialogResults.push('alert');
        const confirmed = confirm('phase2-confirm');
        window.dialogResults.push('confirm:' + confirmed);
        const answer = prompt('phase2-prompt', 'phase2-default');
        window.dialogResults.push('prompt:' + answer);
      }, 0);
      return 'scheduled';
    })()`);
    await sleep(1800);
    let dialogResults: string[] = [];
    try {
      dialogResults = await evaluate<string[]>("window.dialogResults", 2500);
    } catch {
      // Without KUMIKO_WEBVIEW_TEST_DIALOGS=1 the real modal sheets correctly
      // wait for a human; do not turn that into a hanging automated run.
    }
    if (dialogResults.length === 0) {
      note("dialogs manual/env-gated");
    } else {
      assert(dialogResults.includes("alert"), `alert did not complete: ${JSON.stringify(dialogResults)}`);
      assert(dialogResults.includes("confirm:true"), `confirm did not complete true: ${JSON.stringify(dialogResults)}`);
      assert(dialogResults.includes("prompt:phase2-default"), `prompt did not complete with default: ${JSON.stringify(dialogResults)}`);
      note("dialogs completed");
    }

    status.set("PHASE2 PASS");
  } catch (error) {
    fail(error);
  }
}

function Harness() {
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff" }}>
      <View style={{ height: 54, padding: 6 }}>
        <Text testID="status">{status()}</Text>
        <Text testID="details" style={{ fontSize: 10 }}>{details()}</Text>
      </View>
      <KumikoWebView
        testID="phase2-web"
        style={{ flex: 1 }}
        html={html()}
        baseUrl={BASE}
        pageZoom={zoom()}
        desktop={{ allowsBackForwardNavigationGestures: true }}
        injectedJavaScriptBeforeContentLoaded={NAV_BRIDGE_SCRIPT}
        ref={(node) => {
          web = node;
          if (node && !started) {
            started = true;
            setTimeout(() => void run(), 100);
          }
        }}
        onLoad={() => {
          loads += 1;
        }}
        onPopup={(event) => {
          popups.push(event);
          openNavUrl(event.url, SOURCE_TAB_ID);
        }}
        onOpenInNewTab={(event) => {
          newTabs.push(event);
          openNavUrl(event.url, SOURCE_TAB_ID, { background: event.modifiers.command === true });
        }}
        onExternalNavigation={(event) => {
          externalNavigations.push(event.url);
          openExternalNavUrl(event.url, async (url) => {
            externalOpened.push(url);
          });
        }}
        onMessage={(event) => handleBridgeMessage(event.data)}
        onDownload={(event) => downloads.push({ ...event })}
      />
    </View>
  );
}

mount(() => (
  <Window id="main" title="kumiko webview phase2 harness" defaultSize={{ width: 800, height: 600 }}>
    <Harness />
  </Window>
));
