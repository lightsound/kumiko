// Lifecycle fixture v2 background worker. Storage writes are explicit harness
// commands only, so a value written before an update proves survival when it
// reads back afterwards; nothing here writes on its own.
browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message?.type === "kumiko-second-write") {
      await browser.storage.local.set({ kumikoSecond: message.value });
      return { written: true, value: message.value };
    }
    if (message?.type === "kumiko-second-probe") {
      const stored = await browser.storage.local.get("kumikoSecond");
      return {
        probe: true,
        marker: "v2",
        storageValue: stored.kumikoSecond ?? null,
        runtimeId: browser.runtime?.id || null,
        workerOrigin: self.location?.origin || null,
        senderTabUrl: sender.tab && sender.tab.url ? sender.tab.url : null,
      };
    }
    return { error: "unknown second fixture message type" };
  })().then(sendResponse, (error) => {
    sendResponse({ error: String(error && error.message ? error.message : error) });
  });
  return true;
});
