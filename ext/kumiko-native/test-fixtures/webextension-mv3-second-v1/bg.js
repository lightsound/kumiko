// Lifecycle fixture v1 background worker. Storage writes are explicit harness
// commands only, so a value written before an update proves survival when it
// reads back afterwards; nothing here writes on its own. The mutation-measurement
// command is harness-only fixture surface: it calls the browser mutation APIs
// deliberately and reports precise settlement outcomes without ever being part
// of the production browser surface.
const apiTypes = {
  action: typeof browser.action,
  browserAction: typeof browser.browserAction,
  commands: typeof browser.commands,
  declarativeNetRequest: typeof browser.declarativeNetRequest,
  options: typeof browser.options,
  runtime: typeof browser.runtime,
  runtimeId: typeof browser.runtime?.id,
  runtimeGetURL: typeof browser.runtime?.getURL,
  runtimeOpenOptionsPage: typeof browser.runtime?.openOptionsPage,
  storage: typeof browser.storage,
  storageLocal: typeof browser.storage?.local,
  storageLocalGet: typeof browser.storage?.local?.get,
  tabs: typeof browser.tabs,
  tabsCreate: typeof browser.tabs?.create,
  tabsUpdate: typeof browser.tabs?.update,
  tabsRemove: typeof browser.tabs?.remove,
  tabsReload: typeof browser.tabs?.reload,
  tabsSetZoom: typeof browser.tabs?.setZoom,
  tabsGetZoom: typeof browser.tabs?.getZoom,
  tabsGoBack: typeof browser.tabs?.goBack,
  tabsGoForward: typeof browser.tabs?.goForward,
  tabsCaptureVisibleTab: typeof browser.tabs?.captureVisibleTab,
  windows: typeof browser.windows,
  windowsCreate: typeof browser.windows?.create,
  windowsUpdate: typeof browser.windows?.update,
  windowsRemove: typeof browser.windows?.remove,
  windowsGetAll: typeof browser.windows?.getAll,
  alarms: typeof browser.alarms,
  scripting: typeof browser.scripting,
  notARealApi: typeof browser.notARealApi,
};

const MUTATION_TIMEOUT_MS = 1200;
const MUTATION_POST_GRACE_MS = 750;
const MUTATION_HIJACK_URL = "http://127.0.0.1:18081/mutation/target";

function errorText(error) {
  return String(error && error.message ? error.message : error);
}

function describeValue(value) {
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const description = { type };
  if (value === undefined) return description;
  if (["string", "number", "boolean", "bigint"].includes(type) || value === null) {
    description.value = value === null ? null : String(value);
    if (type !== "string" && value !== null) description.raw = value;
    return description;
  }
  try {
    description.json = JSON.stringify(value);
  } catch (error) {
    description.serializationError = errorText(error);
    description.string = String(value);
  }
  if ((type === "object" || type === "array") && value) {
    const summary = {};
    for (const key of ["id", "index", "url", "title", "active", "selected", "highlighted", "windowId", "status", "type", "state", "focused"]) {
      if (Object.prototype.hasOwnProperty.call(value, key)) summary[key] = value[key];
    }
    if (Object.keys(summary).length > 0) description.summary = summary;
  }
  return description;
}

async function settleOutcome(call, invoke) {
  const started = Date.now();
  let promise;
  try {
    promise = invoke();
  } catch (error) {
    return {
      call,
      outcome: "threw",
      errorName: error && error.name ? String(error.name) : null,
      errorText: errorText(error),
      elapsedMs: Date.now() - started,
    };
  }
  if (!promise || typeof promise.then !== "function") {
    return {
      call,
      outcome: "non-promise-return",
      value: describeValue(promise),
      elapsedMs: Date.now() - started,
    };
  }
  const settled = promise.then(
    (value) => ({ state: "resolved", value }),
    (error) => ({ state: "rejected", error }),
  );
  const bounded = new Promise((resolve) => {
    setTimeout(() => resolve({ state: "unsettled" }), MUTATION_TIMEOUT_MS);
  });
  const result = await Promise.race([settled, bounded]);
  const elapsedMs = Date.now() - started;
  if (result.state === "unsettled") {
    return {
      call,
      outcome: `unsettled-after-${MUTATION_TIMEOUT_MS}ms`,
      boundedMs: MUTATION_TIMEOUT_MS,
      elapsedMs,
    };
  }
  if (result.state === "resolved") {
    return {
      call,
      outcome: "resolved",
      value: describeValue(result.value),
      elapsedMs,
    };
  }
  return {
    call,
    outcome: "rejected",
    errorName: result.error && result.error.name ? String(result.error.name) : null,
    errorText: errorText(result.error),
    elapsedMs,
  };
}

const summarizeMutationTab = (tab) => ({
  id: tab.id,
  index: tab.index,
  url: tab.url,
  title: tab.title,
  active: tab.active,
  selected: tab.selected,
  highlighted: tab.highlighted,
  pinned: tab.pinned,
  windowId: tab.windowId,
  status: tab.status,
});

const summarizeMutationWindow = (window) => ({
  id: window.id,
  type: window.type,
  state: window.state,
  focused: window.focused,
});

async function safeQuery(label, invoke) {
  try {
    return { label, value: await invoke(), error: null };
  } catch (error) {
    return { label, value: null, error: errorText(error) };
  }
}

async function queryMutationBrowserState() {
  const tabResult = await safeQuery("tabs.query", () => browser.tabs.query({}));
  const windowResult = await safeQuery(
    "windows.getAll",
    () => (browser.windows?.getAll ? browser.windows.getAll({}) : Promise.reject(new Error("browser.windows.getAll is not a function"))),
  );
  const rawTabs = Array.isArray(tabResult.value) ? tabResult.value : null;
  const rawWindows = Array.isArray(windowResult.value) ? windowResult.value : null;
  const tabs = rawTabs ? rawTabs.map(summarizeMutationTab) : null;
  const windows = rawWindows ? rawWindows.map(summarizeMutationWindow) : null;
  const windowIds = tabs ? [...new Set(tabs.map((tab) => tab.windowId).filter((id) => typeof id === "number"))].sort((a, b) => a - b) : null;
  return {
    tabs,
    tabCount: tabs ? tabs.length : null,
    tabUrls: tabs ? tabs.map((tab) => tab.url || "") : null,
    windowIds,
    windows,
    windowCount: windows ? windows.length : null,
    tabsError: tabResult.error,
    windowsError: windowResult.error,
  };
}

async function measureMutationSurface(sender) {
  const before = await queryMutationBrowserState();
  const senderTabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
  const senderWindowId = sender && sender.tab && typeof sender.tab.windowId === "number" ? sender.tab.windowId : null;
  // Mutations deliberately target the other tab rather than the sender: the
  // attack being measured is a background-tab hijack, and keeping the sender
  // out of the line of fire means the measurement channel itself survives to
  // report even when a mutation path leaks.
  const otherTab = (before.tabs || []).find((tab) => tab.id !== senderTabId);
  const otherTabId = otherTab && typeof otherTab.id === "number" ? otherTab.id : null;
  const mutationTargetId = otherTabId ?? senderTabId;
  const calls = [];
  const specifications = [
    ["browser.tabs.create", () => browser.tabs.create({ url: MUTATION_HIJACK_URL, active: false })],
    ["browser.tabs.update(url)", () => browser.tabs.update(mutationTargetId, { url: MUTATION_HIJACK_URL })],
    ["browser.tabs.update(active)", () => browser.tabs.update(mutationTargetId, { active: true })],
    ["browser.tabs.update(pinned)", () => browser.tabs.update(mutationTargetId, { pinned: true })],
    ["browser.tabs.setZoom", () => browser.tabs.setZoom(mutationTargetId, 1.75)],
    ["browser.tabs.reload", () => browser.tabs.reload(mutationTargetId)],
    ["browser.tabs.goBack", () => browser.tabs.goBack(mutationTargetId)],
    ["browser.tabs.goForward", () => browser.tabs.goForward(mutationTargetId)],
    ["browser.windows.create", () => browser.windows.create({ url: MUTATION_HIJACK_URL })],
    ["browser.windows.update(state=minimized)", () => browser.windows.update(senderWindowId, { state: "minimized" })],
    ["browser.tabs.remove", () => browser.tabs.remove(mutationTargetId)],
    ["browser.windows.remove", () => browser.windows.remove(senderWindowId)],
    ["browser.tabs.captureVisibleTab", () => browser.tabs.captureVisibleTab(senderWindowId, { format: "png" })],
  ];
  for (const [call, invoke] of specifications) {
    calls.push(await settleOutcome(call, invoke));
  }
  await new Promise((resolve) => setTimeout(resolve, MUTATION_POST_GRACE_MS));
  const after = await queryMutationBrowserState();
  return {
    marker: "v1",
    timeoutMs: MUTATION_TIMEOUT_MS,
    postGraceMs: MUTATION_POST_GRACE_MS,
    hijackUrl: MUTATION_HIJACK_URL,
    senderTabId,
    senderWindowId,
    mutationTargetId,
    before,
    calls,
    after,
  };
}

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message?.type === "kumiko-second-write") {
      await browser.storage.local.set({ kumikoSecond: message.value });
      return { written: true, value: message.value, runtimeId: browser.runtime?.id || null, contentRuntimeId: message.contentRuntimeId || null };
    }
    if (message?.type === "kumiko-second-mutation") {
      const measurement = await measureMutationSurface(sender);
      await browser.storage.local.set({ kumikoMutationMeasurement: measurement });
      return { mutation: measurement, runtimeId: browser.runtime?.id || null, contentRuntimeId: message.contentRuntimeId || null };
    }
    if (message?.type === "kumiko-second-probe") {
      const stored = browser.storage?.local?.get ? await browser.storage.local.get("kumikoSecond") : {};
      const mutationStored = browser.storage?.local?.get ? await browser.storage.local.get("kumikoMutationMeasurement") : {};
      return {
        probe: true,
        marker: "v1",
        seq: message.seq ?? null,
        storageValue: stored.kumikoSecond ?? null,
        mutationMeasurement: mutationStored.kumikoMutationMeasurement ?? null,
        runtimeId: browser.runtime?.id || null,
        contentRuntimeId: message.contentRuntimeId || null,
        workerOrigin: self.location?.origin || null,
        senderTabUrl: sender.tab && sender.tab.url ? sender.tab.url : null,
        apiTypes,
      };
    }
    return { error: "unknown second fixture message type" };
  })().then(sendResponse, (error) => {
    sendResponse({ error: String(error && error.message ? error.message : error) });
  });
  return true;
});
