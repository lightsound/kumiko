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
import { IconBtn } from "./panels/viewport";
export { listDrag, favoritesIslandRoot, favoritesIslandProbe } from "./dnd";

// ---------------- vertical tabs panel ----------------

function TabRow(props: { tabId: string }) {
  const t = () => tabs()[props.tabId];
  const tt = t();
  if (!tt) return <View />;
  const sel = () => selectedTabIds().has(props.tabId);
  const toggleSelect = () => {
    const s = new Set(selectedTabIds());
    if (s.has(props.tabId)) s.delete(props.tabId);
    else s.add(props.tabId);
    selectedTabIds.set(s);
  };
  const responder = rowPanResponder(props.tabId);
  // rows the drag would move render dimmed in the preview: they stay in the
  // list as the placeholder gap, the floating overlay carries the real one
  const dimmed = () => {
    const d = listDrag();
    if (!d) return false;
    return dragMovers(d).has(props.tabId);
  };

  const copySelection = async () => {
    const ids = selectedTabIds();
    const list = ids.size && ids.has(props.tabId) ? [...ids] : [props.tabId];
    const text = list.map((id) => tabs()[id]?.url).filter(Boolean).join("\n");
    if (text) await Clipboard.writeText(text);
  };

  const pasteBelow = async () => {
    const text = await Clipboard.readText();
    if (!text) return;
    const urls = urlsOfClipboardText(text);
    if (urls.length) createTabsBelow(urls, props.tabId);
  };

  const openMenu = async (e: any) => {
    // a right-clicked row joins the selection when none is
    if (!selectedTabIds().has(props.tabId) && selectedTabIds().size === 0) {
      selectedTabIds.set(new Set([props.tabId]));
    }
    const n = Math.max(1, selectedTabIds().size);
    const clip = (await Clipboard.readText()) ?? "";
    const pasteCount = urlsOfClipboardText(clip).length;
    Menu.popup([
      { label: n > 1 ? `Copy ${n} URLs` : "Copy URL", onSelect: copySelection },
      { label: "Paste Copied URLs Below", disabled: pasteCount === 0, onSelect: pasteBelow },
      { type: "separator" },
      ...(tt.kind === "normal"
        ? [
            n > 1
              ? { label: `Sleep ${n} Tabs`, onSelect: () => { for (const id of selectedTabIds()) sleepTab(id); selectedTabIds.set(new Set()); } }
              : { label: "Sleep", onSelect: () => sleepTab(props.tabId) },
            { label: "Close", destructive: true, onSelect: () => closeTab(props.tabId) },
          ]
        : [{ label: "Sleep", onSelect: () => sleepTab(props.tabId) }]),
    ], e?.pagePosition);
  };

  const hovered = signal(false);
  // on screen in some viewport right now (each split group has one active panel)
  const onScreen = () => {
    const l = layout();
    if (!l) return false;
    const key = panelKey(props.tabId);
    return allGroupsInCenter(l).some((g) => (g.panels ?? [])[(g.activeIndex ?? 0)] === key);
  };
  return (
    <View
      class={
        "flex-row items-center gap-1.5 px-2 py-1 rounded " +
        (sel() ? "bg-primary/20 " : onScreen() ? "bg-primary/10 " : "hover:bg-muted ") +
        (dimmed() ? "opacity-30 " : tt.sleeping ? "opacity-50" : "")
      }
      style={{ cursor: "default" }}
      {...responder.panHandlers}
      onContextMenu={openMenu}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      ref={(r) => {
        if (r) rowRefs.set(props.tabId, r);
        else rowRefs.delete(props.tabId);
      }}
    >
      {tt.favicon ? (
        <Image src={tt.favicon} style={{ width: 14, height: 14, borderRadius: 2 }} />
      ) : (
        <View style={{ width: 14, height: 14 }} />
      )}
      <View class="flex-1" onPress={(e) => {
        if (e?.modifiers?.shift) {
          selectRangeTo(props.tabId);
        } else if (e?.modifiers?.platform) {
          toggleSelect();
          selectionAnchor.set(props.tabId);
        } else if (e?.modifiers?.alt) {
          const g = targetGroupId();
          if (g != null) moveTabToGroup(props.tabId, g);
        } else {
          selectedTabIds.set(new Set());
          selectionAnchor.set(props.tabId);
          activateTab(props.tabId);
        }
      }}>
        <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>
          {tt.sleeping ? "💤 " : ""}
          {tt.title || tt.url || "New tab"}
        </Text>
      </View>
      {tt.kind === "normal" && hovered() && (
        <Button
          onPress={() => sleepTab(props.tabId)}
          class="px-1 rounded hover:bg-background"
          accessibilityLabel="Sleep tab"
        >
          <Text class="text-xs text-muted-foreground">💤</Text>
        </Button>
      )}
      {tt.kind === "normal" && hovered() && (
        <Button
          onPress={() => closeTab(props.tabId)}
          class="px-1 rounded hover:bg-background"
          accessibilityLabel="Close tab"
        >
          <Text class="text-xs text-muted-foreground">×</Text>
        </Button>
      )}
    </View>
  );
}

export function TabsPanel() {
  const sp = () => spaces().find((s) => s.id === activeSpaceId());
  const pinned = () =>
    Object.values(tabs())
      .filter((t) => t.kind === "pinned" && t.spaceId === activeSpaceId())
      .sort((a, b) => a.order - b.order);
  const normals = () =>
    Object.values(tabs())
      .filter((t) => t.kind === "normal" && t.spaceId === activeSpaceId())
      .sort((a, b) => a.order - b.order);
  const selCount = () => selectedTabIds().size;

  const sleepSelected = () => {
    for (const id of selectedTabIds()) sleepTab(id);
    selectedTabIds.set(new Set());
  };

  return (
    <View class="flex-1 flex-col bg-background" style={{ marginLeft: 4, marginRight: 4, marginBottom: 4, paddingLeft: 4, paddingRight: 4, paddingBottom: 12, borderBottomLeftRadius: 10, borderBottomRightRadius: 10, overflow: "hidden" }}>
      {/* spaces */}
      <View class="flex-row flex-wrap items-center gap-1 px-2 py-1">
        {spaces().map((s) => (
          <Button onPress={() => switchSpace(s.id)} class={"px-1.5 py-0.5 rounded " + (s.id === activeSpaceId() ? "bg-accent" : "hover:bg-muted")} accessibilityLabel={s.name}>
            <Text class="text-base">{s.icon}</Text>
          </Button>
        ))}
        <Button onPress={() => createSpace(`Space ${spaces().length + 1}`, "✨")} class="px-1.5 py-0.5 rounded hover:bg-muted" accessibilityLabel="New space">
          <Text class="text-sm text-muted-foreground">+</Text>
        </Button>
      </View>
      <Scroll
        class="flex-1"
        onContextMenu={async (e) => {
          const clip = (await Clipboard.readText()) ?? "";
          const pasteCount = urlsOfClipboardText(clip).length;
          Menu.popup([
            {
              label: "Paste Copied URLs",
              disabled: pasteCount === 0,
              onSelect: async () => {
                const urls = urlsOfClipboardText(clip);
                if (urls.length) createTabsBelow(urls, null);
              },
            },
          ], e?.pagePosition);
        }}
      >
        <View class="flex-col gap-0.5 p-1">
          {pinned().length > 0 && (
            <View class="flex-col gap-0.5">
              <Text class="px-2 pt-1 text-xs text-muted-foreground">Pinned</Text>
              {previewOrder(pinned(), "pinned").map((t) => (
                <TabRow tabId={t.id} />
              ))}
              <View class="h-px bg-border my-1" />
            </View>
          )}
          {previewOrder(normals(), "normal").map((t) => (
            <TabRow tabId={t.id} />
          ))}
        </View>
      </Scroll>
    </View>
  );
}

// ---------------- favorites panel ----------------

// favicon for a favorite: the harvested one, else the host's /favicon.ico
// convention, else a letter tile once even that fails to load
function FavIcon(props: { tab: any }) {
  const failed = signal(false);
  const src = () => {
    if (props.tab.favicon) return props.tab.favicon;
    try { return new URL(props.tab.url).origin + "/favicon.ico"; } catch { return ""; }
  };
  if (failed() || !src()) {
    return (
      <View class="items-center justify-center bg-muted" style={{ width: 20, height: 20, borderRadius: 4 }}>
        <Text class="text-xs text-muted-foreground">{(hostOf(props.tab.url) || "?").replace(/^www\./, "").charAt(0).toUpperCase()}</Text>
      </View>
    );
  }
  return (
    <Image
      src={src()}
      style={{ width: 20, height: 20, borderRadius: 4 }}
      onError={() => failed.set(true)}
    />
  );
}

function FavItem(props: { tabId: string; index: number }) {
  const tt = () => tabs()[props.tabId];
  const responder = rowPanResponder(props.tabId);
  const dimmed = () => {
    const d = listDrag();
    if (!d) return false;
    return dragMovers(d).has(props.tabId);
  };
  return (
    <View
      ref={(r) => {
        if (r) favRefs.set(props.tabId, r);
        else favRefs.delete(props.tabId);
      }}
      {...responder.panHandlers}
      class={dimmed() ? "opacity-30" : ""}
    >
      <Button onPress={() => activateTab(props.tabId)} class="flex-col items-center w-9 py-1 rounded hover:bg-muted" accessibilityLabel={tt()?.title || tt()?.url || ""}>
        <FavIcon tab={tt()} />
      </Button>
    </View>
  );
}

export function FavoritesPanel() {
  const favs = () => previewOrder(Object.values(tabs()).filter((t) => t.kind === "favorite").sort((a, b) => a.order - b.order), "favorite");
  return (
    <View
      class="flex-1 flex-col bg-background"
      style={{ position: "relative", marginLeft: 4, marginRight: 4, marginBottom: 4, borderBottomLeftRadius: 10, borderBottomRightRadius: 10, overflow: "hidden" }}
      ref={(r) => { favoritesRootRef.current = r; }}
    >
      <Scroll class="max-h-40">
        <View class="flex-row flex-wrap gap-1 px-3 pb-3 pt-1">
          {favs().map((t, i) => (
            <FavItem tabId={t.id} index={i} />
          ))}
        </View>
      </Scroll>
      {/* islands: this panel is a rounded surface over the window canvas */}
      <View
        ref={(r) => { favoritesProbeRef.current = r; }}
        class="absolute"
        style={{ right: 0, bottom: 0, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
      />
    </View>
  );
}

// ---- command palette (⌘T): Arc-style bar over a dim backdrop ----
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

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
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
