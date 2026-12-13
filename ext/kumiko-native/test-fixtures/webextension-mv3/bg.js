const EVENT_LOG_CAP = 300;

// The log is deliberately worker-memory only. The harness clears it immediately
// before each transition it proves, so persistence across worker idle restarts
// would only mix unrelated transitions (and persistent storage would even mix
// separate harness runs). A worker restart cannot lose an event that happens
// while it is stopped: the event itself is what starts the worker again.
let eventLog = [];
let eventSeq = 0;

const summarize = (tab) => ({
  id: tab.id,
  index: tab.index,
  url: tab.url,
  title: tab.title,
  active: tab.active,
  selected: tab.selected,
  highlighted: tab.highlighted,
  windowId: tab.windowId,
  status: tab.status,
});

const plain = (value) => {
  try {
    return JSON.parse(JSON.stringify(value || {}));
  } catch {
    return {};
  }
};

const eventApiPresence = {
  created: !!browser.tabs?.onCreated?.addListener,
  activated: !!browser.tabs?.onActivated?.addListener,
  updated: !!browser.tabs?.onUpdated?.addListener,
  removed: !!browser.tabs?.onRemoved?.addListener,
  moved: !!browser.tabs?.onMoved?.addListener,
  highlighted: !!browser.tabs?.onHighlighted?.addListener,
};

function recordEvent(type, details) {
  eventSeq += 1;
  eventLog.push({ seq: eventSeq, type, ...plain(details) });
  if (eventLog.length > EVENT_LOG_CAP) eventLog.splice(0, eventLog.length - EVENT_LOG_CAP);
}

async function readEventLog() {
  return eventLog.map((entry) => ({ ...entry }));
}

async function clearEventLog() {
  eventLog = [];
}

if (browser.tabs?.onCreated?.addListener) {
  browser.tabs.onCreated.addListener((tab) => {
    recordEvent("created", { tab: summarize(tab) });
  });
}
if (browser.tabs?.onActivated?.addListener) {
  browser.tabs.onActivated.addListener((activeInfo) => {
    recordEvent("activated", plain(activeInfo));
  });
}
if (browser.tabs?.onUpdated?.addListener) {
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    recordEvent("updated", {
      tabId,
      changeInfo: plain(changeInfo),
      tab: tab ? summarize(tab) : null,
    });
  });
}
if (browser.tabs?.onRemoved?.addListener) {
  browser.tabs.onRemoved.addListener((tabId, removeInfo) => {
    recordEvent("removed", { tabId, removeInfo: plain(removeInfo) });
  });
}
if (browser.tabs?.onMoved?.addListener) {
  browser.tabs.onMoved.addListener((tabId, moveInfo) => {
    recordEvent("moved", { tabId, moveInfo: plain(moveInfo) });
  });
}
if (browser.tabs?.onHighlighted?.addListener) {
  browser.tabs.onHighlighted.addListener((highlightInfo) => {
    recordEvent("highlighted", plain(highlightInfo));
  });
}

async function tabSnapshot() {
  const tabs = await browser.tabs.query({});
  const activeTabs = await browser.tabs.query({ active: true });
  return {
    tabs: tabs.map(summarize),
    activeTabs: activeTabs.map(summarize),
  };
}

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    await browser.storage.local.set({ kumikoProbe: "roundtrip" });
    const stored = await browser.storage.local.get("kumikoProbe");
    const base = {
      message,
      senderUrl: sender.url || null,
      senderTabUrl: sender.tab && sender.tab.url ? sender.tab.url : null,
      storageValue: stored.kumikoProbe || null,
    };
    // Content scripts in every tab ping the worker as soon as they load. Keep
    // that hot path independent of tabs.query so concurrent page loads cannot
    // turn the fixture itself into a query stress test; the deliberate probe
    // messages below perform the query serially from the harness.
    if (message?.type === "kumiko-ping") {
      return {
        ...base,
        pong: true,
      };
    }
    if (message?.type === "kumiko-clear-events") {
      await clearEventLog();
      return {
        ...base,
        cleared: true,
        eventLog: [],
        eventApiPresence,
      };
    }
    if (message?.type === "kumiko-probe") {
      const snapshot = await tabSnapshot();
      Object.assign(base, snapshot);
      return {
        ...base,
        probe: true,
        eventLog: await readEventLog(),
        eventApiPresence,
      };
    }
    return {
      ...base,
      pong: false,
      error: "unknown fixture message type",
    };
  })().then(sendResponse, (error) => {
    sendResponse({
      pong: false,
      error: String(error && error.message ? error.message : error),
    });
  });
  return true;
});
