// kumiko — a malleable browser. Root composition: window, dock layout, shortcuts.
import { mount, signal, effect, View, Text, Image, keymap } from "nsh";
import { DockArea, type DockAreaLayout, type DockTab, type DockDropIndicator } from "nsh/base";
import { Window, Menu } from "nsh/desktop";
import {
  tabs, spaces, activeSpaceId, layout, booted, focusedGroupId, panelKey, tabIdOf,
  bootstrap, createTab, closeTab, sleepTab, startAutoSleep, scheduleSave, newNodeId,
  panelsOptions, allGroupsInCenter, centerOf, findGroupOfPanel, updateTab, tabs as tabsSignal,
  reopenClosedTab, closedStack,
} from "./src/store";
import { ViewportPanel, TabsPanel, FavoritesPanel, ExtensionsPanel, webviews, findBar, findSteppers, addrRefs, listDrag, dragPos, CommandPaletteOverlay, openCommandBar, favoritesIslandRoot, favoritesIslandProbe } from "./src/ui";
import { signal as signal2 } from "nsh";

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
      layout: { type: "split", id: newNodeId(), axis: "horizontal", children: [{ type: "tabs", id: newNodeId(), panels: ["extensions"], activeIndex: 0 }], sizes: [null] },
      size: 100,
      open: false,
    },
  } as any;
}

// active browser tab id of the focused viewport group
function focusedActiveTabId(): string | null {
  const l = layout();
  if (!l) return null;
  const groups = allGroupsInCenter(l);
  const fg = focusedGroupId();
  const g = groups.find((x) => x.id === fg) ?? groups.find((x) => (x.panels ?? []).some((k: string) => tabIdOf(k)));
  if (!g) return null;
  const keys = (g.panels ?? []) as string[];
  const idx = Math.min(g.activeIndex ?? 0, keys.length - 1);
  return keys[idx] ? tabIdOf(keys[idx]) : null;
}

function closeActiveOrSleep() {
  const id = focusedActiveTabId();
  if (!id) return;
  const t = tabs()[id];
  if (!t) return;
  if (t.kind === "normal") closeTab(id);
  else sleepTab(id); // pinned/favorites: sleep instead of close
}

function nthTab(n: number) {
  const l = layout();
  if (!l) return;
  const groups = allGroupsInCenter(l);
  const fg = focusedGroupId();
  const g = groups.find((x) => x.id === fg) ?? groups[0];
  if (!g) return;
  const keys = ((g.panels ?? []) as string[]).filter((k) => tabIdOf(k));
  const key = keys[n - 1] ?? (n === 9 ? keys[keys.length - 1] : null);
  if (!key) return;
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  const apply = (node: any) => {
    if (!node) return;
    if (node.type === "tabs" && node.id === g.id) {
      const i = (node.panels ?? []).indexOf(key);
      if (i >= 0) node.activeIndex = i;
    }
    if (node.type === "split") for (const c of node.children ?? []) apply(c);
  };
  apply((copy as any).center);
  layout.set(copy);
}

const TOOL_TITLES: Record<string, string> = {
  tabs: "Tabs",
  favorites: "Favorites",
  extensions: "Extensions",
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
          { type: "separator" },
          {
            label: "Reopen Closed Tab",
            shortcut: "mod+shift+t",
            disabled: closedStack().length === 0,
            onSelect: () => reopenClosedTab(),
          },
          { type: "separator" },
          {
            label: "Close Tab",
            shortcut: "mod+w",
            disabled: !focusedTabKey(),
            onSelect: () => { const key = focusedTabKey(); const id = key ? tabIdOf(key) : null; if (id) closeTab(id); },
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

  effect(() => {
    if (!booted()) return;
    if (!layout()) {
      // first run: build the layout with a fresh tab already inside (favorites don't count — they start asleep)
      const hasNormal = Object.values(tabs()).some((t) => t.kind !== "favorite");
      if (!hasNormal) {
        const id = createTab("", { activate: false });
        layout.set(defaultLayout(panelKey(id)));
        updateTab(id, { sleeping: false, lastActiveAt: Date.now() });
      } else {
        layout.set(defaultLayout(null));
      }
    }
    scheduleSave();
  });

  const panelWidths = signal2({} as Record<string, number>);
  const panelProbeRefs = new Map<string, { root: any; probe: any }>();

// the panel showing at the top of the left dock: the first leaf down the tree.
// it sits under the window's traffic lights, so its strip grows to clear them
function topLeftPanelKey(): string | null {
  const l = layout();
  let node: any = (l as any)?.left?.layout;
  while (node && node.type === "split") node = (node.children ?? [])[0];
  if (!node || node.type !== "tabs") return null;
  const keys = (node.panels ?? []) as string[];
  return keys[Math.min(node.activeIndex ?? 0, keys.length - 1)] ?? null;
}

  // islands geometry, single source: the gap unit is 8; margins are halves.
  // widths are measured truth: one probe pair per panel region, serialized so
  // the async measure bridge cannot race the writeback
  effect(() => {
    let alive = true;
    (async () => {
      const measureAll = async () => {
        const next: Record<string, number> = { ...panelWidths() };
        let changed = false;
        for (const [key, refs] of [...panelProbeRefs.entries()]) {
          if (!refs.root || !refs.probe) continue;
          try {
            const [a, b] = await Promise.all([refs.root.measure(), refs.probe.measure()]);
            const ax = a?.pagePosition?.x, bx = b?.pagePosition?.x;
            if (typeof ax === "number" && typeof bx === "number" && isFinite(ax) && isFinite(bx)) {
              const w = Math.round(bx - ax);
              if (w > 40 && Math.abs((next[key] ?? 0) - w) > 1) {
                next[key] = w;
                changed = true;
              }
            }
          } catch {}
        }
        if (changed) panelWidths.set(next);
      };
      let lastLayout = layout();
      while (alive) {
        // splitter drags rewrite the layout signal continuously: measure right
        // after them instead of waiting out a poll — the strips track live
        if (layout() !== lastLayout) {
          lastLayout = layout();
          await measureAll();
          await measureAll();
        } else {
          await measureAll();
        }
        await new Promise((r) => setTimeout(r, 90));
      }
    })();
    return () => {
      alive = false;
    };
  });

  // islands: every panel floats on a muted canvas, so each rounded surface
  // reads as its own area (the jetbrains islands separation)
  const renderPanel = (panel: { id: string }) => {
    const key = panel.id;
    const tid = tabIdOf(key);
    let inner;
    if (tid) inner = <ViewportPanel tabId={tid} />;
    else if (key === "tabs") inner = <TabsPanel />;
    else if (key === "favorites") inner = <FavoritesPanel />;
    else if (key === "extensions") inner = <ExtensionsPanel />;
    else inner = <Text class="p-4 text-foreground">{key}</Text>;
    return (
      <View
        class="flex-1 flex-col"
        style={{ backgroundColor: "#ccd5e0", position: "relative" }}
        ref={(r) => {
          const e = panelProbeRefs.get(key) ?? { root: null, probe: null };
          e.root = r;
          panelProbeRefs.set(key, e);
        }}
      >
        {inner}
        <View
          ref={(r) => {
            const e = panelProbeRefs.get(key) ?? { root: null, probe: null };
            e.probe = r;
            panelProbeRefs.set(key, e);
          }}
          style={{ position: "absolute", right: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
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
    // browser panels: no horizontal strip — the vertical tab list is the only tab UI.
    // a zero-size tab collapses the whole bar, which sizes purely to its content.
    // browser panels never show a strip — the vertical tab list is their ui.
    // tool panels get a slim transparent grab strip: it reads as the panel's
    // own top padding, but the dock's panel drag starts from it. the strip of
    // whatever panel sits at the left dock's top grows to clear the lights
    if (tid) {
      // one continuous strip per panel: only the first segment renders, the
      // rest collapse — per-segment copies would gap like the early tool strips
      if (tab.index !== 0) return <View style={{ width: 0, height: 0, overflow: "hidden" }} />;
      const stripWidth = () => {
        const ws = panelWidths();
        if (ws[key] != null) return Math.max(24, ws[key] - 8);
        const grp = findGroupOfPanel(centerOf(layout()), key) as any;
        for (const k of (grp?.panels ?? [])) {
          if (ws[k] != null) return Math.max(24, ws[k] - 8);
        }
        return 232;
      };
      return (
        <View
          style={{
            height: 12,
            width: stripWidth(),
            marginLeft: 4, marginTop: 4,
            borderTopLeftRadius: 10, borderTopRightRadius: 10,
            backgroundColor: "#ffffff",
          }}
        />
      );
    }
    return (
      <View
        style={{
          height: tab.panel === topLeftPanelKey() ? 30 : 12,
          width: Math.max(80, (panelWidths()[tab.panel] ?? 240) - 8),
          marginLeft: 4, marginTop: 4,
          borderTopLeftRadius: 10, borderTopRightRadius: 10,
          backgroundColor: "#ffffff",
        }}
      />
    );
  };

  const panelTitle = (key: string): string => {
    const tid = tabIdOf(key);
    if (!tid) return TOOL_TITLES[key] ?? key;
    const t = tabs()[tid];
    return t ? (t.title || t.url || "New tab") : "?";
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
    <View class="flex-1" style={{ padding: 4, backgroundColor: "#ccd5e0" }}>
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
            const m = { ...tabs() };
            delete m[tid];
            tabsSignal.set(m);
            scheduleSave();
          } else {
            // pinned/favorite removed by user gesture: treat as sleep
            updateTab(tid, { sleeping: true });
          }
        }
      }}
      handleClass="bg-transparent"
      tabBarClass="flex-row bg-transparent"
      tabClass=""
      dropIndicatorClass="bg-primary/15 border-2 border-primary rounded-lg"
      renderDropIndicator={renderDropIndicator}
      renderDragPreview={renderDragPreview}
      renderTab={renderTab}
      renderPanel={renderPanel}
    />
    </If>
    </View>
    {/* cursor blanket: a transparent layer that keeps the cursor grabbing across every panel
        boundary (web contents, inputs and buttons would otherwise win cursor resolution) */}
    <If when={dockDragging() || listDrag() != null}>
      <View class="absolute inset-0" style={{ zIndex: 998, cursor: "grabbing" }} />
    </If>
    <CommandPaletteOverlay />
    {/* vertical-list drag overlay: drop highlight + pointer-following preview (hit-test excluded) */}
    <If when={listDrag() != null}>
      <View class="absolute inset-0" style={{ zIndex: 999, pointerEvents: "none" }}>
        <If when={listDrag()?.target != null}>
          <View
            class="absolute border-2 border-primary rounded-lg"
            style={{
              left: listDrag()?.target?.rect.x ?? 0,
              top: listDrag()?.target?.rect.y ?? 0,
              width: listDrag()?.target?.rect.w ?? 0,
              height: listDrag()?.target?.rect.h ?? 0,
              backgroundColor: "rgba(59,130,246,0.15)",
            }}
          >
            <View class="flex-1 items-center justify-center">
              <View class="w-10 h-10 rounded-full bg-primary/80 items-center justify-center">
                <Text class="text-base text-primary-foreground">
                  {listDrag()?.target?.kind === "left" ? "◀" :
                   listDrag()?.target?.kind === "right" ? "▶" :
                   listDrag()?.target?.kind === "top" ? "▲" :
                   listDrag()?.target?.kind === "bottom" ? "▼" :
                   listDrag()?.target?.kind === "favorite" ? "★" : "⊕"}
                </Text>
              </View>
            </View>
          </View>
        </If>
        <View
          class="absolute items-center justify-center rounded-md bg-popover border border-border"
          style={{
            left: dragPos().x,
            top: dragPos().y,
            width: 28, height: 28,
            pointerEvents: "none",
          }}
        >
          <DragIcon tabId={listDrag()?.tabId ?? ""} />
        </View>
      </View>
    </If>
    </View>
  );
}

bootstrap().then(() => {
  startAutoSleep();
});

mount(() => (
  <Window id="main" title="kumiko" defaultSize={{ width: 1680, height: 1050 }} titleBar={{ style: "hidden" }}>
    <App />
  </Window>
));
