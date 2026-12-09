// kumiko panels: viewport (webview+address bar), vertical tabs, favorites, extensions.
import { signal, effect, View, Text, Scroll, WebView, Clipboard, type WebViewRef, type WebViewNavigation } from "nsh";
import { Button, Input } from "nsh/base";
import {
  tabs, spaces, activeSpaceId, focusedGroupId, panelKey, tabIdOf, updateTab,
  activateTab, closeTab, sleepTab, createTab, switchSpace, createSpace, addFavorite, removeFavorite, newId,
} from "./store";

// live webview refs by tab id
export const webviews = new Map<string, WebViewRef>();
// address bar input refs by tab id
export const addrRefs = new Map<string, any>();

// find-in-page state: which tab's bar is open + query
export const findBar = signal<{ tabId: string | null; open: boolean }>({ tabId: null, open: false });

// multi-select in vertical tabs
export const selectedTabIds = signal<Set<string>>(new Set());

export function displayUrl(url: string): string {
  return url.startsWith("about:") ? "" : url;
}

export function normalizeUrl(input: string): string {
  const s = input.trim();
  if (!s) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return s;
  if (/^[^\s]+\.[^\s]{2,}$/.test(s)) return `https://${s}`;
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

const SCROLL_REPORTER = `
(function(){
  if (window.__kumikoScroll) return; window.__kumikoScroll = true;
  var t = null;
  window.addEventListener('scroll', function(){
    if (t) return;
    t = setTimeout(function(){
      t = null;
      try { window.nsh.postMessage(JSON.stringify({ type: 'scroll', y: window.scrollY })); } catch (e) {}
    }, 400);
  }, { passive: true });
})();
`;

function IconBtn(props: { label: string; onPress: () => void; dim?: boolean }) {
  return (
    <Button onPress={props.onPress} class="px-1.5 py-0.5 rounded hover:bg-muted" accessibilityLabel={props.label}>
      <Text class={"text-sm " + (props.dim ? "text-muted-foreground" : "text-foreground")}>{props.label}</Text>
    </Button>
  );
}

export function ViewportPanel(props: { tabId: string }) {
  const tabId = props.tabId;
  let web!: WebViewRef;
  let addrInput!: any;
  const nav = signal<WebViewNavigation | null>(null);
  const editing = signal<string | null>(null);

  effect(() => {
    if (web) webviews.set(tabId, web);
    if (addrInput) addrRefs.set(tabId, addrInput);
    return () => {
      if (webviews.get(tabId) === web) webviews.delete(tabId);
      if (addrRefs.get(tabId) === addrInput) addrRefs.delete(tabId);
    };
  });

  const tab = () => tabs()[tabId];

  const submit = (text: string) => {
    const url = normalizeUrl(text);
    if (!url) return;
    editing.set(null);
    const cur = tab()?.url;
    if (url === cur) {
      web?.reload();
      return;
    }
    updateTab(tabId, { url, scrollY: 0 });
    try {
      web?.load({ src: url });
    } catch {
      // webview not ready yet; src prop will pick it up
    }
  };

  const restoreScroll = () => {
    const y = tab()?.scrollY ?? 0;
    if (y > 0) {
      try { web?.injectJavaScript(`window.scrollTo(0, ${Math.round(y)});`); } catch {}
    }
  };

  const findOpen = () => findBar().open && findBar().tabId === tabId;
  const findQuery = signal("");

  const doFind = () => {
    const q = findQuery();
    if (!q) return;
    try {
      web?.injectJavaScript(`window.find(${JSON.stringify(q)}, false, false, true, false, true, false);`);
    } catch {}
  };

  const t0 = tab();
  return (
    <View class="flex-1 flex-col bg-background">
      {/* per-viewport address bar */}
      <View class="flex-row items-center gap-1 px-2 py-1 border-b border-border bg-background">
        <IconBtn label="◀" dim={!nav()?.canGoBack} onPress={() => nav()?.canGoBack && web?.goBack()} />
        <IconBtn label="▶" dim={!nav()?.canGoForward} onPress={() => nav()?.canGoForward && web?.goForward()} />
        <IconBtn label={nav()?.loading ? "✕" : "⟳"} onPress={() => (nav()?.loading ? web?.stopLoading() : web?.reload())} />
        <View class="flex-1">
          <Input
            ref={addrInput}
            class="h-7 px-2 text-sm rounded-md bg-muted text-foreground"
            value={editing() ?? displayUrl(nav()?.url ?? tab()?.url ?? "")}
            placeholder="Search or enter address"
            testID="addr"
            selectTextOnFocus
            autoCorrect={false}
            autoCapitalize="none"
            submitBehavior="blurAndSubmit"
            onChange={(e) => editing.set(e.value)}
            onSubmit={(e) => submit(e.text)}
          />
        </View>
        <IconBtn label="☆" onPress={() => {
          const tt = tab();
          if (tt?.url) addFavorite(tt.url, tt.title || tt.url);
        }} />
        <IconBtn label="🔍" onPress={() => findBar.set({ tabId, open: !findOpen() })} />
      </View>
      {/* find bar */}
      {findOpen() && (
        <View class="flex-row items-center gap-1 px-2 py-1 border-b border-border bg-muted">
          <View class="flex-1">
            <Input
              class="h-6 px-2 text-sm rounded bg-background text-foreground"
              placeholder="Find in page"
              autoFocus
              defaultValue=""
              submitBehavior="submit"
              onChange={(e) => findQuery.set(e.value)}
              onSubmit={() => doFind()}
            />
          </View>
          <IconBtn label="Next" onPress={doFind} />
          <IconBtn label="✕" onPress={() => findBar.set({ tabId: null, open: false })} />
        </View>
      )}
      {/* web content */}
      <View class="flex-1">
        <WebView
          ref={web}
          src={t0?.url || "about:blank"}
          class="flex-1"
          injectedJavaScript={SCROLL_REPORTER}
          desktop={{ allowsBackForwardNavigationGestures: true }}
          onNavigationStateChange={(n) => {
            nav.set(n);
            if (!n.loading) editing.set(null);
            const tt = tab();
            if (!tt) return;
            const patch: any = {};
            if (n.url && n.url !== tt.url && !n.url.startsWith("about:")) patch.url = n.url;
            if (n.title && n.title !== tt.title) patch.title = n.title;
            if (Object.keys(patch).length) updateTab(tabId, { ...patch, lastActiveAt: Date.now() });
          }}
          onLoad={() => restoreScroll()}
          onMessage={(e) => {
            try {
              const m = JSON.parse(e.data);
              if (m?.type === "scroll" && typeof m.y === "number") {
                const tt = tab();
                if (tt && Math.abs((tt.scrollY ?? 0) - m.y) > 4) updateTab(tabId, { scrollY: m.y });
              }
            } catch {}
          }}
        />
      </View>
    </View>
  );
}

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
  return (
    <View
      class={
        "flex-row items-center gap-1 px-2 py-1 rounded " +
        (sel() ? "bg-accent " : "hover:bg-muted ") +
        (tt.sleeping ? "opacity-50" : "")
      }
    >
      <Button onPress={toggleSelect} class="px-0.5 rounded" accessibilityLabel="Select tab">
        <Text class="text-xs text-muted-foreground">{sel() ? "●" : "○"}</Text>
      </Button>
      <View class="flex-1" onPress={() => { activateTab(props.tabId); }}>
        <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>
          {tt.sleeping ? "💤 " : ""}
          {tt.title || tt.url || "New tab"}
        </Text>
      </View>
      {tt.kind === "normal" && (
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
    Object.values(tabs()).filter((t) => t.kind === "pinned" && t.spaceId === activeSpaceId());
  const normals = () =>
    Object.values(tabs())
      .filter((t) => t.kind === "normal" && t.spaceId === activeSpaceId())
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
  const selCount = () => selectedTabIds().size;

  const copySelected = async () => {
    const ids = selectedTabIds();
    const list = ids.size ? [...ids] : Object.keys(tabs()).filter((id) => tabs()[id]?.spaceId === activeSpaceId() && tabs()[id]?.kind === "normal");
    const text = list.map((id) => tabs()[id]?.url).filter(Boolean).join("\n");
    if (text) await Clipboard.writeText(text);
  };

  const sleepSelected = () => {
    for (const id of selectedTabIds()) sleepTab(id);
    selectedTabIds.set(new Set());
  };

  const pasteOpen = async () => {
    const text = await Clipboard.readText();
    if (!text) return;
    const urls = text.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^https?:\/\/\S+$/.test(s));
    for (const u of urls) createTab(u, { activate: false });
    if (urls.length) {
      const last = Object.values(tabs()).filter((t) => urls.includes(t.url)).pop();
      if (last) activateTab(last.id);
    }
  };

  return (
    <View class="flex-1 flex-col bg-background">
      {/* spaces */}
      <View class="flex-row items-center gap-1 px-2 py-2 border-b border-border">
        {spaces().map((s) => (
          <Button onPress={() => switchSpace(s.id)} class={"px-1.5 py-0.5 rounded " + (s.id === activeSpaceId() ? "bg-accent" : "hover:bg-muted")} accessibilityLabel={s.name}>
            <Text class="text-base">{s.icon}</Text>
          </Button>
        ))}
        <Button onPress={() => createSpace(`Space ${spaces().length + 1}`, "✨")} class="px-1.5 py-0.5 rounded hover:bg-muted" accessibilityLabel="New space">
          <Text class="text-sm text-muted-foreground">+</Text>
        </Button>
      </View>
      {/* actions row */}
      <View class="flex-row items-center gap-1 px-2 py-1 border-b border-border">
        <IconBtn label="＋" onPress={() => createTab("")} />
        <IconBtn label="💤" onPress={sleepSelected} />
        <IconBtn label="Copy" onPress={copySelected} />
        <IconBtn label="Paste" onPress={pasteOpen} />
        {selCount() > 0 && <Text class="text-xs text-muted-foreground">{selCount()}</Text>}
      </View>
      <Scroll class="flex-1">
        <View class="flex-col gap-0.5 p-1">
          {pinned().length > 0 && (
            <View class="flex-col gap-0.5">
              <Text class="px-2 pt-1 text-xs text-muted-foreground">Pinned</Text>
              {pinned().map((t) => (
                <TabRow tabId={t.id} />
              ))}
              <View class="h-px bg-border my-1" />
            </View>
          )}
          {normals().map((t) => (
            <TabRow tabId={t.id} />
          ))}
        </View>
      </Scroll>
    </View>
  );
}

// ---------------- favorites panel ----------------

export function FavoritesPanel() {
  const favs = () => Object.values(tabs()).filter((t) => t.kind === "favorite");
  const stateOf = (t: any) => {
    if (t.sleeping) return t.lastActiveAt ? "💤" : "⚪";
    return "🟢";
  };
  return (
    <View class="flex-col bg-background">
      <Scroll class="max-h-40">
        <View class="flex-row flex-wrap gap-1 p-2">
          {favs().map((t) => (
            <Button onPress={() => activateTab(t.id)} class="flex-col items-center w-14 py-1 rounded hover:bg-muted" accessibilityLabel={t.title || t.url}>
              <Text class="text-lg">{stateOf(t) === "⚪" ? "⚪" : stateOf(t) === "💤" ? "💤" : "🟢"}</Text>
              <Text class="text-xs text-foreground" style={{ numberOfLines: 1 }}>{t.title || hostOf(t.url)}</Text>
            </Button>
          ))}
        </View>
      </Scroll>
    </View>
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
