// Lifecycle fixture v2 background worker. Storage writes are explicit harness
// commands only, so a value written before an update proves survival when it
// reads back afterwards; nothing here writes on its own.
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
  windows: typeof browser.windows,
  windowsCreate: typeof browser.windows?.create,
  alarms: typeof browser.alarms,
  scripting: typeof browser.scripting,
  notARealApi: typeof browser.notARealApi,
};

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message?.type === "kumiko-second-write") {
      await browser.storage.local.set({ kumikoSecond: message.value });
      return { written: true, value: message.value };
    }
    if (message?.type === "kumiko-second-probe") {
      const stored = browser.storage?.local?.get ? await browser.storage.local.get("kumikoSecond") : {};
      return {
        probe: true,
        marker: "v2",
        storageValue: stored.kumikoSecond ?? null,
        runtimeId: browser.runtime?.id || null,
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
