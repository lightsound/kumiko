// kumiko — a malleable browser. Root composition: window, dock layout, shortcuts.
import { mount, signal, effect, View, Text, Image, keymap, windowSize } from "nsh";
import { DockArea, TitleBar, type DockAreaLayout, type DockNode, type DockTab, type DockDropIndicator, type DockInfo } from "nsh/base";
import { Window, Menu, Application, type WindowRef } from "nsh/desktop";
import {
  tabs, spaces, activeSpaceId, layout, booted, focusedGroupId, panelKey, tabIdOf,
  bootstrap, createTab, sleepTab, startAutoSleep, scheduleSave, newNodeId,
  panelsOptions, allGroupsInCenter, centerOf, findGroupOfPanel, updateTab, tabs as tabsSignal,
  reopenClosedTab, closedStack, switchSpace, touchTabMru, finalizeClosedTab, focusedActiveTabId, zoomTab,
} from "./src/store";
import { ViewportPanel, TabsPanel, FavoritesPanel, ExtensionsPanel, HistoryPanel, DownloadsPanel, findBar, addrRefs, webRefs, tabDrag, tabDragPos, spaceDrag, spaceDragPos, CommandPaletteOverlay, openCommandBar, viewportHandleDragHandlers, commandBarOpen, commandQuery, commandPrivate } from "./src/ui";
import type { PageZoomCommand } from "./src/zoom";
import { handleQuitRequest, requestCloseTab, requestWindowClose } from "./src/closeflow";
import { signal as signal2 } from "nsh";
import { selectedTabIds, selectionAnchor } from "./src/uistate";
import { claimTabInWindow, ensureMainBrowserWindow, noteBrowserWindowFocused, reconcileTabOwners } from "./src/windows";
import { isIncognitoTab } from "./src/state";

// the white island's outer radius. the focus ring is flush with that edge,
// so its corner radius is the same outer radius, not the smaller inner one
const ISLAND_RADIUS = 10;
const WINDOW_PADDING = 4;
const COMPACT_DOCK_WIDTH = 600;

function dockPanelVisible(key: string): boolean {
  return panelsOptions().find((panel) => panel.id === key)?.visible ?? true;
}

function dockNodeHasVisiblePanels(node: DockNode | null | undefined): boolean {
  if (!node) return false;
  if (node.type === "tabs") return (node.panels ?? []).some(dockPanelVisible);
  return (node.children ?? []).some(dockNodeHasVisiblePanels);
}

// true while a dock tab drag is in progress (tracked from the drag preview's lifetime)
const dockDragging = signal2(false);

function focusAddressBar(tabId: string) {
  const r = addrRefs.get(tabId);
  try { r?.focus?.(); } catch {}
}


function defaultLayout(firstPanelKey: string | null): DockAreaLayout {
  const group = { type: "tabs", id: newNodeId(), panels: firstPanelKey ? [firstPanelKey] : [], activeIndex: 0 };
  return {
    center: { type: "split", id: newNodeId(), axis: "horizontal", children: [group], sizes: [null] },
    left: {
      layout: {
        type: "split",
        axis: "vertical",
        id: newNodeId(),
        children: [
          { type: "split", id: newNodeId(), axis: "horizontal", children: [{ type: "tabs", id: newNodeId(), panels: ["favorites"], activeIndex: 0 }], sizes: [null] },
          { type: "split", id: newNodeId(), axis: "horizontal", children: [{ type: "tabs", id: newNodeId(), panels: ["tabs"], activeIndex: 0 }], sizes: [null] },
        ],
        sizes: [null, null],
      },
      size: 230,
      open: true,
    },
    bottom: {
      layout: { type: "split", id: newNodeId(), axis: "horizontal", children: [{ type: "tabs", id: newNodeId(), panels: ["history", "downloads", "extensions"], activeIndex: 0 }], sizes: [null] },
      size: 200,
      open: false,
    },
  } as any;
}

// the main window's ref, captured when it opens: close arbitration vetoes
// the close button (closeOnPress false) and closes imperatively on approval
let mainWindowRef: WindowRef | null = null;

const TOOL_PANEL_COMPONENTS: Record<string, () => any> = {
  tabs: TabsPanel,
  favorites: FavoritesPanel,
  extensions: ExtensionsPanel,
  history: HistoryPanel,
  downloads: DownloadsPanel,
};

function toolPanelElement(key: string) {
  const ToolPanel = TOOL_PANEL_COMPONENTS[key];
  return ToolPanel ? <ToolPanel /> : <Text class="p-4 text-foreground">{key}</Text>;
}

// the center tree's groups and the tracked focus, read together by the
// focused-tab helpers below
function centerGroupsAndFocus() {
  return { groups: allGroupsInCenter(layout()), fg: focusedGroupId() };
}

function closeActiveOrSleep() {
  const id = focusedActiveTabId("main");
  if (!id) return;
  const t = tabs()[id];
  if (!t) return;
  if (t.kind === "normal") requestCloseTab(id, "keyboard");
  else sleepTab(id); // pinned/favorites: sleep instead of close
}

function focusAddressBarActive() {
  const id = focusedActiveTabId("main");
  if (id) focusAddressBar(id);
}

// the group keyboard tab commands act on: the tracked focused group, else the first
function focusedGroup(): any {
  const { groups, fg } = centerGroupsAndFocus();
  return groups.find((x) => x.id === fg) ?? groups[0] ?? null;
}

// point a group's active panel at `key`: panels may mix tab and tool keys,
// so the index is resolved inside the group's own panel list
function activateGroupKey(groupId: number, key: string) {
  const l = layout();
  if (!l) return;
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  const apply = (node: any) => {
    if (!node) return;
    if (node.type === "tabs" && node.id === groupId) {
      const i = (node.panels ?? []).indexOf(key);
      if (i >= 0) node.activeIndex = i;
    }
    if (node.type === "split") for (const c of node.children ?? []) apply(c);
  };
  apply((copy as any).center);
  layout.set(copy);
  focusedGroupId.set(groupId);
  const tid = tabIdOf(key);
  if (tid) touchTabMru(tid);
}

function showGroupKey(g: any, key: string) {
  activateGroupKey(g.id, key);
  const tid = tabIdOf(key);
  if (tid) updateTab(tid, { lastActiveAt: Date.now() });
}

function nthTab(n: number) {
  const g = focusedGroup();
  if (!g) return;
  const keys = ((g.panels ?? []) as string[]).filter((k) => tabIdOf(k));
  const key = keys[n - 1] ?? (n === 9 ? keys[keys.length - 1] : null);
  if (key) showGroupKey(g, key);
}

// ctrl+tab / ctrl+shift+tab: cycle the tab panels of the focused group
function cycleTab(dir: 1 | -1) {
  const g = focusedGroup();
  if (!g) return;
  const panels = (g.panels ?? []) as string[];
  const keys = panels.filter((k) => tabIdOf(k));
  if (keys.length < 2) return;
  const cur = panels[Math.min(g.activeIndex ?? 0, panels.length - 1)];
  const pos = keys.indexOf(cur);
  const key = keys[(pos < 0 ? 0 : pos + dir + keys.length) % keys.length];
  showGroupKey(g, key);
}

// ctrl+digit: switch spaces in row order
function nthSpace(n: number) {
  const sps = spaces();
  const s = sps[n - 1] ?? (n === 9 ? sps[sps.length - 1] : undefined);
  if (s) switchSpace("main", s.id);
}

// the webview of the focused viewport's active tab, for ⌘[/⌘]/⌘R
function focusedWeb() {
  const id = focusedActiveTabId("main");
  return id ? webRefs.get(id) ?? null : null;
}

function webCommand(cmd: "back" | "forward" | "reload") {
  const w = focusedWeb();
  if (!w) return;
  if (cmd === "back") w.goBack();
  else if (cmd === "forward") w.goForward();
  else w.reload();
}

function focusedTabIncognito(): boolean {
  const id = focusedActiveTabId("main");
  return id ? isIncognitoTab(tabs()[id]) : false;
}

function fillPasswordFocused() {
  // Native incognito handling is deliberately redundant with this chrome-side
  // guard: either layer alone makes fill inert for private tabs.
  if (focusedTabIncognito()) return;
  focusedWeb()?.vaultFill();
}

function zoomFocusedTab(command: PageZoomCommand) {
  const id = focusedActiveTabId("main");
  if (id) zoomTab(id, command);
}

const TOOL_TITLES: Record<string, string> = {
  tabs: "Tabs",
  favorites: "Favorites",
  extensions: "Extensions",
  history: "History",
  downloads: "Downloads",
};

// the browser panel currently active in the focused viewport, if any
function focusedTabKey(): string | null {
  const l = layout();
  if (!l) return null;
  for (const g of allGroupsInCenter(l)) {
    if (g.id === focusedGroupId()) {
      const key = (g.panels ?? [])[g.activeIndex ?? 0];
      return key && key.startsWith("tab:") ? key : null;
    }
  }
  return null;
}

function App() {
  // application menu: the macOS menu bar, whose shortcuts work app-wide.
  // reactive — the reopen item dims when there is nothing to reopen.
  effect(() => {
    Menu.setApplicationMenu([
      {
        label: "File",
        submenu: [
          { label: "New Tab", shortcut: "mod+t", onSelect: () => openCommandBar() },
          { label: "New Private Tab", shortcut: "mod+shift+n", onSelect: () => openCommandBar({ incognito: true }) },
          { type: "separator" },
          {
            label: "Reopen Closed Tab",
            shortcut: "mod+shift+t",
            disabled: closedStack().length === 0,
            onSelect: () => reopenClosedTab("main"),
          },
          { type: "separator" },
          {
            label: "Close Tab",
            shortcut: "mod+w",
            disabled: !focusedTabKey(),
            onSelect: closeActiveOrSleep,
          },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
          { type: "separator" },
          {
            label: "Find…",
            shortcut: "mod+f",
            disabled: !focusedTabKey(),
            onSelect: () => {
              const key = focusedTabKey();
              const id = key ? tabIdOf(key) : null;
              if (id) findBar.set({ tabId: id, open: true });
            },
          },
          { type: "separator" },
          {
            label: "Fill Password",
            shortcut: "mod+shift+p",
            disabled: !focusedTabKey() || focusedTabIncognito(),
            onSelect: fillPasswordFocused,
          },
        ],
      },
      {
        label: "View",
        submenu: [
          { label: "Back", shortcut: "mod+[", disabled: !focusedTabKey(), onSelect: () => webCommand("back") },
          { label: "Forward", shortcut: "mod+]", disabled: !focusedTabKey(), onSelect: () => webCommand("forward") },
          { type: "separator" },
          { label: "Reload", shortcut: "mod+r", disabled: !focusedTabKey(), onSelect: () => webCommand("reload") },
          { type: "separator" },
          { label: "Zoom In", shortcut: "mod+plus", disabled: !focusedTabKey(), onSelect: () => zoomFocusedTab("in") },
          { label: "Zoom Out", shortcut: "mod+minus", disabled: !focusedTabKey(), onSelect: () => zoomFocusedTab("out") },
          { label: "Reset Zoom", shortcut: "mod+0", disabled: !focusedTabKey(), onSelect: () => zoomFocusedTab("reset") },
          { type: "separator" },
          { label: "Focus Address Bar", shortcut: "mod+l", disabled: !focusedActiveTabId("main"), onSelect: focusAddressBarActive },
        ],
      },
      {
        label: "Window",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          { type: "separator" },
          { role: "toggleFullScreen" },
        ],
      },
    ]);
  });

  // application quit interception: batch-probe every awake live document
  // before the quit proceeds. repeated quit requests coalesce inside closeflow.
  effect(() => {
    return Application.on("quitRequest", () => {
      handleQuitRequest(
        () => Application.quit(),
        () => Application.cancelQuitRequest(),
      );
    });
  });

  // app-wide shortcuts, bound once for the component's lifetime
  effect(() => {
    const digits: Record<string, () => void> = {};
    for (let i = 1; i <= 9; i++) {
      digits[`mod+${i}`] = () => nthTab(i);
      digits[`ctrl+${i}`] = () => nthSpace(i);
    }
    const unbind = keymap.bind({
      "mod+l": focusAddressBarActive,
      "mod+w": closeActiveOrSleep,
      "ctrl+tab": () => cycleTab(1),
      "ctrl+shift+tab": () => cycleTab(-1),
      "mod+[": () => webCommand("back"),
      "mod+]": () => webCommand("forward"),
      "mod+r": () => webCommand("reload"),
      "mod+plus": () => zoomFocusedTab("in"),
      "mod+minus": () => zoomFocusedTab("out"),
      "mod+0": () => zoomFocusedTab("reset"),
      ...digits,
    });
    return () => unbind();
  });

  effect(() => {
    if (!booted()) return;
    if (!layout()) {
      // first run: build the layout with a fresh tab already inside (favorites don't count — they start asleep)
      const hasNormal = Object.values(tabs()).some((t) => t.kind !== "favorite");
      if (!hasNormal) {
        const id = createTab("", { activate: false }, "main");
        const firstLayout = defaultLayout(panelKey(id));
        claimTabInWindow(id, "main");
        layout.set(firstLayout);
        updateTab(id, { sleeping: false, lastActiveAt: Date.now() });
      } else {
        layout.set(defaultLayout(null));
      }
    }
    scheduleSave();
  });

  effect(() => {
    if (!booted()) return;
    reconcileTabOwners();
  });


  // islands: every panel floats on a muted canvas, so each rounded surface
  // reads as its own area (the jetbrains islands separation)
  // a browser panel's group is focused when the group that contains it in
  // the center tree is the tracked focused group. read inside JSX expressions:
  // component bodies themselves are not reactive in NSH
  const panelInFocusedGroup = (key: string) => {
    const l = layout();
    const fg = focusedGroupId();
    if (!l || fg == null) return false;
    return findGroupOfPanel(centerOf(l), key)?.id === fg;
  };

  const renderPanel = (panel: { id: string }) => {
    const key = panel.id;
    const tid = tabIdOf(key);
    const inner = tid ? <ViewportPanel tabId={tid} /> : toolPanelElement(key);
    return (
      <View
        class="flex-1 flex-col"
        style={{ backgroundColor: "#ccd5e0", position: "relative" }}
        onTouchStart={() => {
          if (!tid) return;
          const l = layout();
          if (!l) return;
          for (const g of allGroupsInCenter(l)) {
            if ((g.panels ?? []).includes(key)) { focusedGroupId.set(g.id); break; }
          }
        }}
      >
        {inner}
        {/* lower three sides of the focused island's ring — the tab bar's
            toolbar strip draws the top cap; both fragments live inside the
            group's own layout, so resizing moves them in the same frame with
            no measuring and no lag */}
        <View
          class="absolute inset-0"
          testID={tid ? "focus-ring-sides" : undefined}
          style={{
            borderLeftWidth: 2,
            borderRightWidth: 2,
            borderBottomWidth: 2,
            borderColor: tid && panelInFocusedGroup(key) ? "#3b82f6" : "transparent",
            borderBottomLeftRadius: ISLAND_RADIUS,
            borderBottomRightRadius: ISLAND_RADIUS,
            pointerEvents: "none",
          }}
        />
      </View>
    );
  };


// the drag follower's icon: the page's favicon, its host's /favicon.ico
// convention, or a letter — mirroring the favorites grid, minus the title
function DragIcon(props: { tabId: string }) {
  const t = () => tabsSignal()[props.tabId];
  const src = () => {
    const x = t();
    if (!x) return "";
    if (x.favicon) return x.favicon;
    try { return new URL(x.url).origin + "/favicon.ico"; } catch { return ""; }
  };
  const letter = () => {
    const x = t();
    if (!x) return "?";
    try { return new URL(x.url).hostname.replace(/^www\./, "").charAt(0).toUpperCase() || "?"; } catch { return "?"; }
  };
  if (!src()) {
    return (
      <View class="items-center justify-center bg-muted" style={{ width: 20, height: 20, borderRadius: 4 }}>
        <Text class="text-xs text-muted-foreground">{letter()}</Text>
      </View>
    );
  }
  return <Image src={src()} style={{ width: 20, height: 20, borderRadius: 4 }} />;
}

  const renderTab = (tab: DockTab) => {
    const key = tab.panel;
    const tid = tabIdOf(key);
    // browser panels never show horizontal tab ui — the vertical tab list is
    // their ui — but the first one keeps a zero-width twelve-point spacer so
    // the tab bar row itself remains as the island's top inset. tool panels
    // get a slim transparent grab strip
    if (tid) {
      if (tab.index !== 0) return <View style={{ width: 0, height: 0, overflow: "hidden" }} />;
      return <View style={{ height: 12, width: 0, backgroundColor: "transparent" }} />;
    }
    return (
      <View
        style={{
          height: 12,
          width: "100%",
          backgroundColor: "transparent",
        }}
      />
    );
  };

  const titleStrip = (testID: string) => (
    <TitleBar testID={testID}>
      <View class="flex-1 flex-row items-start pl-1 h-8" style={{ paddingTop: WINDOW_PADDING }}>
        <Text class="text-xs font-semibold text-muted-foreground">kumiko</Text>
      </View>
    </TitleBar>
  );

  const dockAreaCompact = () => windowSize().width - WINDOW_PADDING * 2 < COMPACT_DOCK_WIDTH;

  const leftDockCoversControls = () => {
    const left = layout()?.left;
    return !dockAreaCompact() && left?.open !== false && dockNodeHasVisiblePanels(left?.layout);
  };

  const renderDock = (dock: DockInfo) => {
    if (dock.placement !== "left") return <View style={{ width: 0, height: 0 }} />;
    return titleStrip("traffic-light-titlebar");
  };

  const panelTitle = (key: string): string => {
    const tid = tabIdOf(key);
    if (!tid) return TOOL_TITLES[key] ?? key;
    const t = tabs()[tid];
    return t ? (t.title || t.url || "New tab") : "?";
  };

  // the browser group's toolbar is empty chrome, but unlike a tab it grows
  // into the whole width the zero-width tabs leave in the bar. that makes it
  // both the browser handle and the one place inside DockArea's own layout
  // that can draw the ring's top cap without measuring
  const renderToolbar = (tab: DockTab) => {
    const tid = tabIdOf(tab.panel);
    if (!tid) return <View style={{ width: 0, height: 0 }} />;
    return (
      <View
        testID="focus-ring-cap"
        {...viewportHandleDragHandlers(tid)}
        onPress={() => focusedGroupId.set(tab.group)}
        style={{
          height: 12,
          borderTopWidth: 2,
          borderLeftWidth: 2,
          borderRightWidth: 2,
          borderColor: focusedGroupId() === tab.group ? "#3b82f6" : "transparent",
          borderTopLeftRadius: ISLAND_RADIUS,
          borderTopRightRadius: ISLAND_RADIUS,
        }}
      />
    );
  };

  const renderDragPreview = (tab: DockTab) => {
    effect(() => {
      dockDragging.set(true);
      return () => {
        dockDragging.set(false);
      };
    });
    return (
      <View class="px-3 py-1.5 rounded-lg bg-popover border border-border opacity-90">
        <Text class="text-xs text-popover-foreground" style={{ numberOfLines: 1 }}>
          {panelTitle(tab.panel)}
        </Text>
      </View>
    );
  };

  const renderDropIndicator = (ind: DockDropIndicator) => {
    const arrow =
      ind.side === "left" ? "◀" :
      ind.side === "right" ? "▶" :
      ind.side === "top" ? "▲" :
      ind.side === "bottom" ? "▼" : "⊕";
    return (
      <View class="flex-1 items-center justify-center">
        <View class="w-10 h-10 rounded-full bg-primary/80 items-center justify-center" style={{ cursor: "grabbing" }}>
          <Text class="text-base text-primary-foreground">{arrow}</Text>
        </View>
      </View>
    );
  };

  return (
    <View class="size-full" style={{ cursor: dockDragging() ? "grabbing" : "default" }}>
    <View class="flex-1" style={{ padding: WINDOW_PADDING, backgroundColor: "#ccd5e0" }}>
    <If when={!leftDockCoversControls()}>
      {titleStrip("window-titlebar")}
    </If>
    <View class="flex-1" style={{ minHeight: 0 }}>
    <If
      when={booted() && !!layout()}
      else={
        <View class="flex-1 items-center justify-center bg-background">
          <Text class="text-muted-foreground">kumiko starting…</Text>
        </View>
      }
    >
    <DockArea
      class="size-full"
      layout={layout()}
      panels={panelsOptions()}
      onLayoutChange={(e) => {
        layout.set(e.layout);
        scheduleSave();
      }}
      onPanelActiveChange={({ panel, active }) => {
        if (!active) return;
        const tid = tabIdOf(panel);
        if (tid) {
          touchTabMru(tid);
          updateTab(tid, { lastActiveAt: Date.now() });
          const ll = layout();
          if (ll) {
            for (const g of allGroupsInCenter(ll)) {
              if ((g.panels ?? []).includes(panel)) {
                focusedGroupId.set(g.id);
                break;
              }
            }
          }
        }
      }}
      onPanelRemove={({ panel }) => {
        const tid = tabIdOf(panel);
        if (!tid) return;
        const t = tabs()[tid];
        // if we removed it for sleep, the entity is already marked sleeping — keep it.
        // otherwise the user closed it via the dock UI: delete the entity (normal tabs only).
        if (t && !t.sleeping) {
          if (t.kind === "normal") {
            // same end state as closeTab: the dock closed it, so ⇧⌘T must know
            finalizeClosedTab(tid);
          } else {
            // pinned/favorite removed by user gesture: treat as sleep
            sleepTab(tid);
          }
        }
      }}
      handleClass="bg-transparent"
      tabBarClass="flex-row bg-transparent"
      groupStyle={{ margin: 4, borderRadius: ISLAND_RADIUS, backgroundColor: "#ffffff", overflow: "hidden" }}
      tabClass=""
      dropIndicatorClass="bg-primary/15 border-2 border-primary rounded-lg"
      renderDropIndicator={renderDropIndicator}
      renderDragPreview={renderDragPreview}
      renderTab={renderTab}
      renderToolbar={renderToolbar}
      renderDock={renderDock}
      renderPanel={renderPanel}
    />
    </If>
    </View>
    </View>
    {/* cursor blanket: a transparent layer that keeps the cursor grabbing across every panel
        boundary (web contents, inputs and buttons would otherwise win cursor resolution) */}
    <If when={dockDragging() || tabDrag() != null || spaceDrag() != null}>
      <View class="absolute inset-0" style={{ zIndex: 998, cursor: "grabbing" }} />
    </If>
    <CommandPaletteOverlay />
    {/* tab drag overlay: drop highlight + pointer-following preview (hit-test excluded) */}
    <If when={tabDrag() != null}>
      <View class="absolute inset-0" style={{ zIndex: 999, pointerEvents: "none" }}>
        <If when={tabDrag()?.target != null}>
          <View
            class="absolute border-2 border-primary rounded-lg"
            style={{
              left: tabDrag()?.target?.rect.x ?? 0,
              top: tabDrag()?.target?.rect.y ?? 0,
              width: tabDrag()?.target?.rect.w ?? 0,
              height: tabDrag()?.target?.rect.h ?? 0,
              backgroundColor: "rgba(59,130,246,0.15)",
            }}
          >
            <View class="flex-1 items-center justify-center">
              <View class="w-10 h-10 rounded-full bg-primary/80 items-center justify-center">
                <Text class="text-base text-primary-foreground">
                  {tabDrag()?.target?.kind === "left" ? "◀" :
                   tabDrag()?.target?.kind === "right" ? "▶" :
                   tabDrag()?.target?.kind === "top" ? "▲" :
                   tabDrag()?.target?.kind === "bottom" ? "▼" :
                   tabDrag()?.target?.kind === "favorite" ? "★" : "⊕"}
                </Text>
              </View>
            </View>
          </View>
        </If>
        <View
          class="absolute items-center justify-center rounded-md bg-popover border border-border"
          style={{
            left: tabDragPos().x,
            top: tabDragPos().y,
            width: 28, height: 28,
            pointerEvents: "none",
          }}
        >
          <DragIcon tabId={tabDrag()?.tabId ?? ""} />
        </View>
      </View>
    </If>
    {/* space drag overlay: the same pointer-following chip as the tab drag's,
        carrying the space's icon (hit-test excluded) */}
    <If when={spaceDrag() != null}>
      <View class="absolute inset-0" style={{ zIndex: 999, pointerEvents: "none" }}>
        <View
          class="absolute items-center justify-center rounded-md bg-popover border border-border"
          style={{
            left: spaceDragPos().x,
            top: spaceDragPos().y,
            width: 28, height: 28,
            pointerEvents: "none",
          }}
        >
          <Text class="text-sm">{spaces().find((s) => s.id === spaceDrag()?.spaceId)?.icon ?? ""}</Text>
        </View>
      </View>
    </If>
    </View>
  );
}

ensureMainBrowserWindow({
  selectedTabIds,
  selectionAnchor,
  commandPaletteOpen: commandBarOpen,
  commandPaletteQuery: commandQuery,
  commandPalettePrivate: commandPrivate,
});

bootstrap().then(() => {
  startAutoSleep();
});

mount(() => (
  <Window
    id="main"
    title="kumiko"
    defaultSize={{ width: 1680, height: 1050 }}
    titleBar={{ style: "hidden" }}
    closeOnPress={false}
    onClosePress={() => requestWindowClose(() => mainWindowRef?.close())}
    ref={(ref) => {
      mainWindowRef = ref;
    }}
    onFocusChange={(event) => { if (event.focused) noteBrowserWindowFocused("main"); }}
  >
    <App />
  </Window>
));
