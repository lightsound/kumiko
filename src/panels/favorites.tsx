// the favorites panel: the wrap grid of favorite-site icons.
// hostOf helper shared by the favicon fallback
import { signal, View, Text, Scroll, Image } from "nsh";
import { Button } from "nsh/base";
import { tabs, activateTab } from "../store";
import { rowDragHandlers, rowDragTouchHandlers, dragMovers, tabDrag, previewOrder, favRefs, favoritesRootRef, favoritesProbeRef } from "../dnd";

const ICON_SIZE = 22;
const TILE_MIN = 44;
const TILE_H = 44;
const TILE_CLASS = "flex-col items-center justify-center rounded-xl bg-muted";

function FavIcon(props: { tab: any }) {
  const failed = signal(false);
  const src = () => {
    if (props.tab.favicon) return props.tab.favicon;
    try { return new URL(props.tab.url).origin + "/favicon.ico"; } catch { return ""; }
  };
  if (failed() || !src()) {
    return (
      <View class="items-center justify-center bg-muted" style={{ width: ICON_SIZE, height: ICON_SIZE, borderRadius: 4 }}>
        <Text class="text-xs text-muted-foreground">{(hostOf(props.tab.url) || "?").replace(/^www\./, "").charAt(0).toUpperCase()}</Text>
      </View>
    );
  }
  return (
    <Image
      src={src()}
      style={{ width: ICON_SIZE, height: ICON_SIZE, borderRadius: 4 }}
      onError={() => failed.set(true)}
    />
  );
}

function TileShell(props: { children?: any; ghost?: boolean; onPress?: () => void; accessibilityLabel?: string }) {
  const shell = {
    class: TILE_CLASS + (props.ghost ? " opacity-50" : " hover:bg-background"),
    style: { width: "100%", height: TILE_H },
    testID: "favorite-tile",
  } as const;
  if (props.ghost) {
    return <View {...shell}>{props.children}</View>;
  }
  return (
    <Button {...shell} onPress={props.onPress} accessibilityLabel={props.accessibilityLabel}>
      {props.children}
    </Button>
  );
}

function FavItem(props: { tabId: string }) {
  const tt = () => tabs()[props.tabId];
  const dimmed = () => {
    const d = tabDrag();
    if (!d) return false;
    return dragMovers(d).has(props.tabId);
  };
  return (
    <View
      ref={(r) => {
        if (r) favRefs.set(props.tabId, r);
        else favRefs.delete(props.tabId);
      }}
      {...rowDragTouchHandlers(props.tabId)}
      class={dimmed() ? "opacity-30" : ""}
    >
      <TileShell onPress={() => activateTab(props.tabId)} accessibilityLabel={tt()?.title || tt()?.url || ""}>
        <FavIcon tab={tt()} />
      </TileShell>
    </View>
  );
}

function FavCell(props: { entry: any }) {
  const e = props.entry;
  if (e.__phantom) {
    return (
      <TileShell ghost>
        <FavIcon tab={tabs()[e.sourceId ?? ""]} />
      </TileShell>
    );
  }
  return <FavItem tabId={e.id} />;
}

export function FavoritesPanel() {
  const gridDragHandlers = rowDragHandlers();

  const favs = () => previewOrder(Object.values(tabs()).filter((t) => t.kind === "favorite").sort((a, b) => a.order - b.order), "favorite");
  return (
    <View
      class="flex-1 flex-col bg-background"
      style={{ position: "relative", overflow: "hidden" }}
      ref={(r) => { favoritesRootRef.current = r; }}
      testID="favorites-panel"
    >
      <Scroll class="flex-1">
        <View
          class="gap-2 px-3 pb-3 pt-2"
          style={{ display: "grid", gridTemplateColumns: `repeat(auto-fill, minmax(${TILE_MIN}px, 1fr))` }}
          panActivation={{ activeOffsetX: 4, activeOffsetY: 4 }}
          {...gridDragHandlers}
          testID="favorites-grid"
        >
          {favs().map((t) => <FavCell entry={t} />)}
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

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
