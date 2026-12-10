// the favorites panel: the wrap grid of favorite-site icons.
// hostOf helper shared by the favicon fallback
import { signal, effect, View, Text, Scroll, Image } from "nsh";
import { Button } from "nsh/base";
import { tabs, activateTab } from "../store";
import { containerPanResponder, dragTouchRow, dragMovers, listDrag, previewOrder, favRefs, favoritesRootRef, favoritesProbeRef } from "../dnd";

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

function FavItem(props: { tabId: string; index: number; tileW?: number }) {
  const tt = () => tabs()[props.tabId];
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
      onTouchStart={() => { dragTouchRow.current = props.tabId; }}
      class={dimmed() ? "opacity-30" : ""}
    >
      <Button onPress={() => activateTab(props.tabId)} class="flex-1 flex-col items-center justify-center rounded-xl bg-muted hover:bg-background" style={{ minWidth: 56, height: 56 }} accessibilityLabel={tt()?.title || tt()?.url || ""}>
        <View style={{ transform: [{ scale: 1.4 }] }}>
          <FavIcon tab={tt()} />
        </View>
      </Button>
    </View>
  );
}

const GAP = 8;
const PADX = 12;
const TILE_MIN = 56;
const TILE_H = 56;

export function FavoritesPanel() {
  const gridResponder = containerPanResponder();

  const favs = () => previewOrder(Object.values(tabs()).filter((t) => t.kind === "favorite").sort((a, b) => a.order - b.order), "favorite");
  return (
    <View
      class="flex-1 flex-col bg-background"
      style={{ position: "relative", overflow: "hidden" }}
      ref={(r) => { favoritesRootRef.current = r; }}
    >
      <Scroll class="flex-1">
        <View class="flex-row flex-wrap gap-2 px-3 pb-3 pt-2" panActivation={{ activeOffsetX: 4, activeOffsetY: 4 }} {...gridResponder.panHandlers}>
          {favs().map((t, i) => (
            t.__phantom
              ? <View class="flex-1 items-center justify-center opacity-50 rounded-xl bg-muted" style={{ minWidth: 56, height: 56 }}>
                  <FavIcon tab={tabs()[t.sourceId ?? ""]} />
                </View>
              : <FavItem tabId={t.id} index={i} />
          ))}
          {/* invisible fillers: they absorb the last row's free space so its
              tiles keep the width of full rows — pure flex, no measuring */}
          {[0,1,2,3,4,5,6,7,8,9].map((n) => (
            <View class="flex-1" style={{ minWidth: 56, height: 0, pointerEvents: "none" }} />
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

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
