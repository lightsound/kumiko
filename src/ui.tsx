// kumiko panels: viewport (webview+address bar), vertical tabs, favorites, extensions.
import { signal, effect, View, Text, Scroll, WebView, Image, Clipboard, PanResponder, keymap, type WebViewRef, type WebViewNavigation } from "nsh";
import { Menu } from "nsh/desktop";
import { Button, Input, Command } from "nsh/base";
import { tabs, spaces, activeSpaceId, panelKey, updateTab, activateTab, closeTab, sleepTab, createTab, switchSpace, createSpace, splitViewportWithNewTab, moveTabToGroup, targetGroupId, unsplitGroup, layout, allGroupsInCenter, centerOf, findGroupOfPanel, createTabsBelow, urlsOfClipboardText } from "./store";
import {
  listDrag, dragMovers, rowPanResponder, previewOrder,
  viewportRootRefs, viewportProbeRefs, rowRefs, favRefs, favoritesRootRef, favoritesProbeRef,
} from "./dnd";
import { selectedTabIds, selectionAnchor, selectRangeTo } from "./uistate";
// re-exports for App.tsx, which imports everything through this module
export { ViewportPanel, findBar, findSteppers, webviews, addrRefs } from "./panels/viewport";
export { TabsPanel } from "./panels/tabs";
export { FavoritesPanel } from "./panels/favorites";
import { IconBtn } from "./panels/viewport";
export { listDrag, dragPos, favoritesIslandRoot, favoritesIslandProbe } from "./dnd";

// ---------------- vertical tabs panel ----------------

// ---------------- favorites panel ----------------

// favicon for a favorite: the harvested one, else the host's /favicon.ico
// convention, else a letter tile once even that fails to load
export const commandBarOpen = signal(false);
export const commandQuery = signal("");

export function openCommandBar() {
  commandQuery.set("");
  commandBarOpen.set(true);
}

function queryToUrl(q: string): string {
  const t = q.trim();
  if (/^https?:\/\//i.test(t)) return t;
  if (/^[^\s]+\.[^\s]{2,}$/.test(t)) return "https://" + t;
  return "https://www.google.com/search?q=" + encodeURIComponent(t);
}

// computed inside the JSX expression so it re-evaluates with the query: the
// action row embeds the query verbatim, so the native filter never hides it
function paletteItems() {
  const q = commandQuery();
  const action = {
    id: "open",
    label: q.trim() ? 'Open "' + q.trim() + '"' : "New Tab",
    keywords: [] as string[],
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
  return [action, ...tabItems];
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
            onSelect={(e) => {
              const id = e.id;
              commandBarOpen.set(false);
              if (id === "open") {
                const qq = commandQuery().trim();
                createTab(qq ? queryToUrl(qq) : "");
              } else if (id.startsWith("tab:")) {
                activateTab(id.slice(4));
              }
            }}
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
