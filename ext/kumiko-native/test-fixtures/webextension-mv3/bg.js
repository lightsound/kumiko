browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    await browser.storage.local.set({ kumikoProbe: "roundtrip" });
    const stored = await browser.storage.local.get("kumikoProbe");
    const tabs = await browser.tabs.query({});
    const activeTabs = await browser.tabs.query({ active: true });
    const summarize = (tab) => ({
      id: tab.id,
      index: tab.index,
      url: tab.url,
      title: tab.title,
      active: tab.active,
      selected: tab.selected,
      highlighted: tab.highlighted,
      windowId: tab.windowId,
    });
    return {
      pong: true,
      message,
      senderUrl: sender.url || null,
      senderTabUrl: sender.tab && sender.tab.url ? sender.tab.url : null,
      storageValue: stored.kumikoProbe || null,
      tabs: tabs.map(summarize),
      activeTabs: activeTabs.map(summarize),
    };
  })().then(sendResponse, (error) => {
    sendResponse({
      pong: false,
      error: String(error && error.message ? error.message : error),
    });
  });
  return true;
});
