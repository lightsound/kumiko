// kumiko panels: viewport (webview+address bar), vertical tabs, favorites, extensions.
import { signal, View, Text } from "nsh";
import { Command } from "nsh/base";
import { tabs, createTab, activateTab, history, cycleSearchEngine, focusedActiveTabId, toggleContentBlocking, showToolPanel } from "./store";
import { SEARCH_ENGINES, engineMeta, normalizeUrl } from "./searchengine";
import { contentBlockingEnabled } from "./contentblocking";
import { canonicalSiteKey, forgetSiteSettings } from "./sitesettings";
import { openHistoryEntryById } from "./historyactions";
import { FILTER_SOURCE, rulesetStatus, updateContentBlockingRules } from "./contentblocking-update";
import { showHostNotification } from "./hostnotifications";
// re-exports for App.tsx, which imports everything through this module
export { ViewportPanel, findBar, addrRefs, webRefs } from "./panels/viewport";
export { TabsPanel } from "./panels/tabs";
export { FavoritesPanel } from "./panels/favorites";
export { HistoryPanel } from "./panels/history";
export { DownloadsPanel } from "./panels/downloads";
import { IconBtn, savePdfForTab, webRefs } from "./panels/viewport";
export { tabDrag, tabDragPos, spaceDrag, spaceDragPos, viewportHandleDragHandlers } from "./dnd";

// ---------------- vertical tabs panel ----------------

// ---------------- favorites panel ----------------

// favicon for a favorite: the harvested one, else the host's /favicon.ico
// convention, else a letter tile once even that fails to load
export const commandBarOpen = signal(false);
export const commandQuery = signal("");
export const commandPrivate = signal(false);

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

function paletteAction(id: string, label: string, keywords: string[] = []): PaletteAction {
  return { id, label, keywords, group: "Actions" };
}

function paletteActionOrder(privateFirst: boolean, normal: PaletteAction, privateAction: PaletteAction, rest: PaletteAction[]): PaletteAction[] {
  return privateFirst ? [privateAction, normal, ...rest] : [normal, privateAction, ...rest];
}

function focusedPersistableSiteKey(): string | null {
  const id = focusedActiveTabId("main");
  const tab = id ? tabs()[id] : null;
  if (!tab || tab.incognito) return null;
  return canonicalSiteKey(tab.url);
}

// The persistent schema is updated first; live native components then drop
// their session-only copy of the same origin. Incognito components are not
// touched: their ephemeral consent memory is isolated from normal-site resets.
export function forgetFocusedSiteSettings(): string | null {
  const key = focusedPersistableSiteKey();
  if (!key) return null;
  forgetSiteSettings(key);
  for (const web of new Set(webRefs.values())) web.forgetSitePermissions(key);
  return key;
}

function forgetSitePaletteAction(siteKey: string | null): PaletteAction | null {
  if (!siteKey) return null;
  return paletteAction("forget-site-settings", "Forget Site Settings: " + siteKey, ["forget", "reset", "site", "settings", "permissions", "zoom", "privacy"]);
}

const TOOL_PANEL_PALETTE_ACTIONS: PaletteAction[] = [
  paletteAction("show-history", "Show History Panel", ["history", "panel", "manager"]),
  paletteAction("show-downloads", "Show Downloads Panel", ["downloads", "files", "panel", "manager"]),
];

function browserPaletteActions(
  engineAction: PaletteAction,
  blockingAction: PaletteAction,
  rulesUpdateAction: PaletteAction,
  pdfAction: PaletteAction,
  forgetSiteAction: PaletteAction | null,
): PaletteAction[] {
  const actions = [engineAction, blockingAction, rulesUpdateAction, pdfAction];
  if (forgetSiteAction) actions.push(forgetSiteAction);
  actions.push(...TOOL_PANEL_PALETTE_ACTIONS);
  return actions;
}

function paletteItems() {
  const q = commandQuery();
  const action = paletteAction("open", q.trim() ? 'Open "' + q.trim() + '"' : "New Tab");
  const privateAction = paletteAction("open-private", q.trim() ? 'Open "' + q.trim() + '" in Private Tab' : "New Private Tab", ["private", "incognito", "tab"]);
  const engineAction = paletteAction("search-engine", "Search Engine: " + engineMeta().label, ["search", "engine", "settings", ...SEARCH_ENGINES.map((engine) => engine.id)]);
  const blockingAction = paletteAction("content-blocking", "Content Blocking: " + (contentBlockingEnabled() ? "On" : "Off"), ["content", "blocking", "ads", "trackers", "privacy", "settings"]);
  const rulesUpdateAction = paletteAction("content-blocking-update", rulesUpdateLabel(), ["update", "filter", "rules", "easyprivacy", "easylist", "trackers", "privacy", "ads"]);
  const pdfAction = paletteAction("save-pdf", "Save Page as PDF", ["save", "pdf", "export", "page"]);
  const forgetSiteAction = forgetSitePaletteAction(focusedPersistableSiteKey());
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
  const actions = paletteActionOrder(
    commandPrivate(),
    action,
    privateAction,
    browserPaletteActions(engineAction, blockingAction, rulesUpdateAction, pdfAction, forgetSiteAction),
  );
  return [...actions, ...tabItems, ...histItems];
}

function openPaletteQuery(incognito: boolean) {
  const q = commandQuery().trim();
  createTab(q ? normalizeUrl(q) : "", { incognito }, "main");
}

function saveFocusedPageAsPdf() {
  const tabId = focusedActiveTabId("main");
  if (tabId) savePdfForTab(tabId);
}

function toggleContentBlockingAndReload() {
  const next = toggleContentBlocking();
  const tabId = focusedActiveTabId("main");
  const web = tabId ? webRefs.get(tabId) : null;
  if (web) {
    web.setContentBlocking(next);
    web.reload();
  }
}

// The update action label is the honest status surface next to the action:
// source, activity, size of the active ruleset and failure states.
function rulesUpdateLabel(): string {
  const status = rulesetStatus();
  switch (status.phase) {
    case "updating":
      return "Updating Blocking Rules from EasyPrivacy…";
    case "active":
      return `Update Blocking Rules from EasyPrivacy (${status.outputRules ?? 0} active)`;
    case "update-failed":
      return "Retry Blocking Rules Update from EasyPrivacy (failed)";
    case "cache-failed":
      return "Update Blocking Rules from EasyPrivacy (cached rules unusable)";
    default:
      return "Update Blocking Rules from EasyPrivacy";
  }
}

// The only network fetch of the feature, always user-initiated. After a
// successful update the new compiled ruleset is also re-attached to already
// open webviews; already-loaded page content is not retroactively affected,
// and no reload is forced on the user.
function updateBlockingRulesNow() {
  void (async () => {
    const outcome = await updateContentBlockingRules();
    if (outcome.state === "updated") {
      for (const web of webRefs.values()) {
        web.setContentBlocking(contentBlockingEnabled());
      }
      const count = outcome.metadata.outputRules;
      void showHostNotification(
        "content-blocking-update",
        "Blocking rules updated",
        `${count} rules from ${FILTER_SOURCE.name} (${new URL(FILTER_SOURCE.url).host})`,
      );
    } else if (outcome.state === "unchanged") {
      void showHostNotification(
        "content-blocking-update",
        "Blocking rules already up to date",
        `${FILTER_SOURCE.name} reported no changes`,
      );
    } else {
      void showHostNotification(
        "content-blocking-update",
        "Blocking rules update failed",
        outcome.error,
      );
    }
  })();
}

function selectPaletteItem(id: string) {
  commandBarOpen.set(false);
  const actions: Record<string, () => void> = {
    open: () => openPaletteQuery(false),
    "open-private": () => openPaletteQuery(true),
    "search-engine": cycleSearchEngine,
    "content-blocking": toggleContentBlockingAndReload,
    "content-blocking-update": updateBlockingRulesNow,
    "save-pdf": saveFocusedPageAsPdf,
    "forget-site-settings": () => { forgetFocusedSiteSettings(); },
    "show-history": () => showToolPanel("main", "history"),
    "show-downloads": () => showToolPanel("main", "downloads"),
  };
  const action = actions[id];
  if (action) {
    action();
  } else if (id.startsWith("tab:")) {
    activateTab(id.slice(4), "main");
  } else if (id.startsWith("hist:")) {
    openHistoryEntryById(id.slice(5));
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
