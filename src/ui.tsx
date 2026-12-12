// kumiko panels: viewport (webview+address bar), vertical tabs, favorites, extensions.
import { signal, View, Text } from "nsh";
import { Command } from "nsh/base";
import { tabs, createTab, activateTab, history, cycleSearchEngine, focusedActiveTabId, toggleContentBlocking } from "./store";
import { SEARCH_ENGINES, engineMeta, normalizeUrl } from "./searchengine";
import { contentBlockingEnabled } from "./contentblocking";
// re-exports for App.tsx, which imports everything through this module
export { ViewportPanel, findBar, addrRefs, webRefs } from "./panels/viewport";
export { TabsPanel } from "./panels/tabs";
export { FavoritesPanel } from "./panels/favorites";
import { IconBtn, savePdfForTab, webRefs } from "./panels/viewport";
export { tabDrag, tabDragPos, spaceDrag, spaceDragPos, viewportHandleDragHandlers } from "./dnd";

// ---------------- vertical tabs panel ----------------

// ---------------- favorites panel ----------------

// favicon for a favorite: the harvested one, else the host's /favicon.ico
// convention, else a letter tile once even that fails to load
const commandBarOpen = signal(false);
const commandQuery = signal("");
const commandPrivate = signal(false);

export function openCommandBar(opts: { incognito?: boolean } = {}) {
  commandQuery.set("");
  commandPrivate.set(opts.incognito === true);
  commandBarOpen.set(true);
}

// computed inside the JSX expression so it re-evaluates with the query: the
// action row embeds the query verbatim, so the native filter never hides it
const PALETTE_HISTORY_LIMIT = 50;

type PaletteAction = {
  id: string;
  label: string;
  keywords: string[];
  group: string;
};

function paletteActionOrder(privateFirst: boolean, normal: PaletteAction, privateAction: PaletteAction, rest: PaletteAction[]): PaletteAction[] {
  return privateFirst ? [privateAction, normal, ...rest] : [normal, privateAction, ...rest];
}

function paletteItems() {
  const q = commandQuery();
  const action = {
    id: "open",
    label: q.trim() ? 'Open "' + q.trim() + '"' : "New Tab",
    keywords: [] as string[],
    group: "Actions",
  };
  const privateAction = {
    id: "open-private",
    label: q.trim() ? 'Open "' + q.trim() + '" in Private Tab' : "New Private Tab",
    keywords: ["private", "incognito", "tab"],
    group: "Actions",
  };
  const engineAction = {
    id: "search-engine",
    label: "Search Engine: " + engineMeta().label,
    keywords: ["search", "engine", "settings", ...SEARCH_ENGINES.map((engine) => engine.id)],
    group: "Actions",
  };
  const blockingAction = {
    id: "content-blocking",
    label: "Content Blocking: " + (contentBlockingEnabled() ? "On" : "Off"),
    keywords: ["content", "blocking", "ads", "trackers", "privacy", "settings"],
    group: "Actions",
  };
  const pdfAction = {
    id: "save-pdf",
    label: "Save Page as PDF",
    keywords: ["save", "pdf", "export", "page"],
    group: "Actions",
  };
  const tabItems = Object.values(tabs())
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    .map((t) => ({
      id: "tab:" + t.id,
      label: t.title || t.url || "New tab",
      keywords: [t.url, t.kind === "favorite" ? "favorite" : ""].filter(Boolean) as string[],
      group: "Tabs",
    }));
  // urls already open live in the Tabs group; history fills the rest, recent first
  const tabUrls = new Set(Object.values(tabs()).map((t) => t.url));
  const histItems = history()
    .filter((e) => !tabUrls.has(e.url))
    .slice(0, PALETTE_HISTORY_LIMIT)
    .map((e) => ({
      id: "hist:" + e.id,
      label: e.title || e.url,
      keywords: [e.url],
      group: "History",
    }));
  const actions = paletteActionOrder(commandPrivate(), action, privateAction, [engineAction, blockingAction, pdfAction]);
  return [...actions, ...tabItems, ...histItems];
}

// a history pick prefers a live tab on the same url, else opens a new one in
// the target viewport like any other new tab
function openHistoryEntry(entryId: string) {
  const e = history().find((x) => x.id === entryId);
  if (!e) return;
  const existing = Object.values(tabs()).find((t) => t.url === e.url && !t.sleeping);
  if (existing) activateTab(existing.id);
  else createTab(e.url);
}

function openPaletteQuery(incognito: boolean) {
  const q = commandQuery().trim();
  createTab(q ? normalizeUrl(q) : "", { incognito });
}

function saveFocusedPageAsPdf() {
  const tabId = focusedActiveTabId();
  if (tabId) savePdfForTab(tabId);
}

function toggleContentBlockingAndReload() {
  const next = toggleContentBlocking();
  const tabId = focusedActiveTabId();
  const web = tabId ? webRefs.get(tabId) : null;
  if (web) {
    web.setContentBlocking(next);
    web.reload();
  }
}

function selectPaletteItem(id: string) {
  commandBarOpen.set(false);
  const actions: Record<string, () => void> = {
    open: () => openPaletteQuery(false),
    "open-private": () => openPaletteQuery(true),
    "search-engine": cycleSearchEngine,
    "content-blocking": toggleContentBlockingAndReload,
    "save-pdf": saveFocusedPageAsPdf,
  };
  const action = actions[id];
  if (action) {
    action();
  } else if (id.startsWith("tab:")) {
    activateTab(id.slice(4));
  } else if (id.startsWith("hist:")) {
    openHistoryEntry(id.slice(5));
  }
}

export function CommandPaletteOverlay() {
  return (
    <If when={commandBarOpen()}>
      <View class="absolute inset-0 flex-col items-center justify-center" style={{ zIndex: 1000 }}>
        <View class="absolute inset-0 bg-black/40" onPress={() => commandBarOpen.set(false)} />
        <View class="w-[560px] rounded-xl bg-background border border-border shadow-lg overflow-hidden" style={{ maxHeight: 420 }}>
          <Command
            autoFocus
            items={paletteItems()}
            query={commandQuery()}
            onQueryChange={(e) => commandQuery.set(e.query)}
            onSelect={(e) => selectPaletteItem(e.id)}
            onCancel={() => commandBarOpen.set(false)}
            placeholder="Search tabs or enter a URL"
            accessibilityLabel="Command bar"
            searchBarClass="flex-row items-center gap-2 px-3 py-2.5 border-b border-border"
            searchClass="flex-1 text-sm text-foreground"
            listClass="max-h-72"
            itemClass="px-3 py-1.5 mx-1 text-sm text-foreground rounded-md focus:bg-accent"
            groupClass="px-3 pt-2 pb-1 text-xs text-muted-foreground"
            empty={<Text class="px-3 py-3 text-sm text-muted-foreground">No matching tabs</Text>}
          />
        </View>
      </View>
    </If>
  );
}


// ---------------- extensions tray (v0.1 placeholder) ----------------

export function ExtensionsPanel() {
  const act = (fn: () => void) => fn;
  const focusedWeb = () => {
    // active tab of focused group
    return null; // wired in App via shortcuts for v0.1
  };
  return (
    <View class="flex-row items-center gap-1 px-2 py-1 bg-background">
      <Text class="text-xs text-muted-foreground px-1">Extensions:</Text>
      <IconBtn label="📷" onPress={act(() => {})} />
      <IconBtn label="🌐" onPress={act(() => {})} />
      <IconBtn label="📖" onPress={act(() => {})} />
      <IconBtn label="➕" onPress={act(() => {})} />
    </View>
  );
}
