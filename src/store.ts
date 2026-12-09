// kumiko core state: tabs, spaces, favorites, layout, persistence.
import { signal, computed, effect, Storage } from "nsh";
import type { DockAreaLayout } from "nsh/base";

export type TabKind = "normal" | "pinned" | "favorite";

export interface TabEntity {
  id: string;
  url: string; // "" = fresh, never navigated
  title: string;
  kind: TabKind;
  spaceId: string;
  sleeping: boolean;
  scrollY: number;
  lastActiveAt: number;
}

export interface Space {
  id: string;
  name: string;
  icon: string;
  // arrangement template: ordered viewport groups, each an ordered list of tab panel keys
  arrangement: string[][] | null;
}

type Tree = any;

export const tabs = signal<Record<string, TabEntity>>({});
export const spaces = signal<Space[]>([]);
export const activeSpaceId = signal<string>("");
export const layout = signal<DockAreaLayout | null>(null);
export const focusedGroupId = signal<number | null>(null);
export const booted = signal(false);

export const panelKey = (tabId: string) => `tab:${tabId}`;
export const tabIdOf = (key: string) => (key.startsWith("tab:") ? key.slice(4) : null);

let seq = 1;
export const newId = () => `${Date.now().toString(36)}-${seq++}`;

// ---------- layout tree utilities ----------

export function walkNodes(node: Tree, fn: (n: Tree, parent: Tree | null) => void, parent: Tree | null = null) {
  if (!node) return;
  fn(node, parent);
  if (node.type === "split") for (const c of node.children ?? []) walkNodes(c, fn, node);
}

export function centerOf(l: DockAreaLayout | null): Tree | null {
  return (l as any)?.center ?? null;
}

export function findGroupOfPanel(root: Tree, key: string): Tree | null {
  let found: Tree | null = null;
  walkNodes(root, (n) => {
    if (n.type === "tabs" && (n.panels ?? []).includes(key)) found = n;
  });
  return found;
}

export function allGroupsInCenter(l: DockAreaLayout | null): Tree[] {
  const out: Tree[] = [];
  walkNodes(centerOf(l), (n) => {
    if (n.type === "tabs") out.push(n);
  });
  return out;
}

// insert panel key into group (by group id), activating it. Returns new layout (immutable copy).
export function withPanelInserted(l: DockAreaLayout, groupId: number, key: string): DockAreaLayout {
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  walkNodes((copy as any).center, (n) => {
    if (n.type === "tabs" && n.id === groupId) {
      n.panels = (n.panels ?? []).filter((p: string) => p !== key);
      n.panels.push(key);
      n.activeIndex = n.panels.length - 1;
    }
  });
  return copy;
}

export function withPanelRemoved(l: DockAreaLayout, key: string): DockAreaLayout {
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  const strip = (node: Tree) => {
    if (!node) return;
    if (node.type === "tabs" && node.panels) {
      const i = node.panels.indexOf(key);
      if (i >= 0) {
        node.panels.splice(i, 1);
        if ((node.activeIndex ?? 0) >= node.panels.length) node.activeIndex = Math.max(0, node.panels.length - 1);
      }
    }
    if (node.type === "split") for (const c of node.children ?? []) strip(c);
  };
  strip((copy as any).center);
  for (const edge of ["left", "right", "bottom"] as const) {
    const dock = (copy as any)[edge];
    if (dock?.layout) strip(dock.layout);
  }
  return copy;
}

// extract arrangement template of a space's visible browser panels from center, in reading order
export function extractArrangement(l: DockAreaLayout | null, keys: Set<string>): string[][] {
  const out: string[][] = [];
  for (const g of allGroupsInCenter(l)) {
    const mine = (g.panels ?? []).filter((p: string) => keys.has(p));
    if (mine.length) out.push(mine);
  }
  return out;
}

// ---------- panel visibility ----------

export const TOOL_PANELS = new Set(["tabs", "favorites", "extensions"]);

export function isBrowserPanel(key: string) {
  return key.startsWith("tab:");
}

// a browser tab is visible if it belongs to the active space or is a favorite (and awake)
export function panelVisible(key: string): boolean {
  const tid = tabIdOf(key);
  if (!tid) return true; // tool panels always visible
  const t = tabs()[tid];
  if (!t) return false;
  if (t.sleeping) return false;
  if (t.kind === "favorite") return true;
  return t.spaceId === activeSpaceId();
}

export const panelsOptions = computed(() => {
  const out: { id: string; closable: boolean; zoomable: boolean; visible: boolean }[] = [];
  for (const t of Object.values(tabs())) {
    const key = panelKey(t.id);
    out.push({
      id: key,
      closable: t.kind === "normal",
      zoomable: true,
      visible: panelVisible(key),
    });
  }
  return out;
});

// awake browser keys of a space (incl. favorites logic handled by caller)
export function awakeKeysOfSpace(spaceId: string): Set<string> {
  const s = new Set<string>();
  for (const t of Object.values(tabs())) {
    if (t.sleeping) continue;
    if (t.kind === "favorite" || t.spaceId === spaceId) s.add(panelKey(t.id));
  }
  return s;
}

// ---------- persistence ----------

const SAVE_KEY = "kumiko-state-v1";

interface Persisted {
  tabs: Record<string, TabEntity>;
  spaces: Space[];
  activeSpaceId: string;
  layout: DockAreaLayout | null;
}

let saveTimer: any = null;
export function scheduleSave() {
  if (!booted()) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const data: Persisted = {
      tabs: tabs(),
      spaces: spaces(),
      activeSpaceId: activeSpaceId(),
      layout: layout(),
    };
    Storage.setItem(SAVE_KEY, JSON.stringify(data));
  }, 400);
}

export async function loadState(): Promise<Persisted | null> {
  try {
    const raw = await Storage.getItem(SAVE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function bootstrap() {
  const saved = await loadState();
  if (saved && saved.spaces?.length) {
    tabs.set(saved.tabs ?? {});
    spaces.set(saved.spaces);
    activeSpaceId.set(saved.activeSpaceId || saved.spaces[0].id);
    layout.set(saved.layout ?? null);
  } else {
    const sp: Space = { id: newId(), name: "Main", icon: "🏠", arrangement: null };
    spaces.set([sp]);
    activeSpaceId.set(sp.id);
    seedFavorites(sp.id);
    layout.set(null); // App builds the default layout
  }
  booted.set(true);
}

function seedFavorites(spaceId: string) {
  const seeds: [string, string][] = [
    ["https://github.com", "GitHub"],
    ["https://mail.google.com", "Gmail"],
    ["https://x.com", "X"],
    ["https://www.youtube.com", "YouTube"],
  ];
  const m: Record<string, TabEntity> = {};
  for (const [url, title] of seeds) {
    const id = newId();
    m[id] = { id, url, title, kind: "favorite", spaceId, sleeping: true, scrollY: 0, lastActiveAt: 0 };
  }
  tabs.set(m);
}

// ---------- tab operations ----------
// NOTE: layout mutations happen through the layout signal; App passes it to DockArea.

export function updateTab(id: string, patch: Partial<TabEntity>) {
  const t = tabs()[id];
  if (!t) return;
  tabs.set({ ...tabs(), [id]: { ...t, ...patch } });
  scheduleSave();
}

// focused viewport group: tracked group id if it still exists in center, else first visible browser group in center
export function targetGroupId(): number | null {
  const l = layout();
  if (!l) return null;
  const groups = allGroupsInCenter(l);
  const usable = (g: any) => ((g.panels ?? []) as string[]).some((k) => panelVisible(k));
  const fg = focusedGroupId();
  if (fg != null) {
    const g = groups.find((x) => x.id === fg);
    if (g && usable(g)) return fg;
  }
  for (const g of groups) {
    if (usable(g)) return g.id;
  }
  return null; // caller creates a fresh group
}

export function openTabInGroup(tabId: string, groupId: number | null) {
  const l = layout();
  if (!l) return;
  const key = panelKey(tabId);
  if (groupId != null) {
    layout.set(withPanelInserted(l, groupId, key));
    focusedGroupId.set(groupId);
  } else {
    // no usable group: create one in the center, preserving any existing center as a sibling
    const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
    const g: any = { type: "tabs", panels: [key], activeIndex: 0 };
    const cur = (copy as any).center;
    if (cur && allGroupsInCenter(copy).length > 0) {
      (copy as any).center = { type: "split", axis: "horizontal", children: [g, cur], sizes: [null, null] };
    } else {
      (copy as any).center = g;
    }
    layout.set(copy);
    // group id unknown until the area assigns one; focusedGroupId stays, next activation fixes it
  }
  updateTab(tabId, { sleeping: false, lastActiveAt: Date.now() });
  scheduleSave();
}

export function createTab(url: string, opts: { kind?: TabKind; spaceId?: string; activate?: boolean } = {}) {
  const id = newId();
  const spaceId = opts.spaceId ?? activeSpaceId();
  const ent: TabEntity = {
    id,
    url,
    title: "",
    kind: opts.kind ?? "normal",
    spaceId,
    sleeping: false,
    scrollY: 0,
    lastActiveAt: Date.now(),
  };
  tabs.set({ ...tabs(), [id]: ent });
  if (opts.activate !== false) {
    const g = targetGroupId();
    if (g != null) openTabInGroup(id, g);
  }
  scheduleSave();
  return id;
}

export function closeTab(id: string) {
  const t = tabs()[id];
  if (!t) return;
  if (t.kind !== "normal") return; // pinned/favorites cannot close
  const l = layout();
  if (l) layout.set(withPanelRemoved(l, panelKey(id)));
  const m = { ...tabs() };
  delete m[id];
  tabs.set(m);
  scheduleSave();
}

export function sleepTab(id: string) {
  const t = tabs()[id];
  if (!t || t.sleeping) return;
  const l = layout();
  if (l) layout.set(withPanelRemoved(l, panelKey(id)));
  updateTab(id, { sleeping: true });
}

export function wakeTab(id: string) {
  const t = tabs()[id];
  if (!t) return;
  updateTab(id, { sleeping: false });
  const g = targetGroupId();
  if (g != null) openTabInGroup(id, g);
}

// clicking a tab in the vertical list: focus-follows-tab
export function activateTab(id: string) {
  const t = tabs()[id];
  if (!t) return;
  if (t.sleeping) {
    wakeTab(id);
    return;
  }
  const l = layout();
  if (!l) return;
  const key = panelKey(id);
  const grp = findGroupOfPanel(centerOf(l), key);
  if (grp) {
    const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
    walkNodes((copy as any).center, (n) => {
      if (n.type === "tabs" && n.id === grp.id) {
        const idx = (n.panels ?? []).indexOf(key);
        if (idx >= 0) n.activeIndex = idx;
      }
    });
    layout.set(copy);
    focusedGroupId.set(grp.id);
    updateTab(id, { lastActiveAt: Date.now() });
  } else {
    // awake but not placed (edge case): place into target group
    const g = targetGroupId();
    if (g != null) openTabInGroup(id, g);
  }
}

// ---------- spaces ----------

export function switchSpace(nextId: string) {
  const cur = activeSpaceId();
  if (cur === nextId) return;
  const l = layout();
  if (!l) {
    activeSpaceId.set(nextId);
    return;
  }
  // 1. save current arrangement (visible browser groups of current space incl. favorites)
  const curKeys = awakeKeysOfSpace(cur);
  const arr = extractArrangement(l, curKeys);
  const sps = spaces().map((s) => (s.id === cur ? { ...s, arrangement: arr.length ? arr : s.arrangement } : s));

  // 2. build new center: incoming space arrangement + parking group for everything else awake
  const nextKeys = awakeKeysOfSpace(nextId);
  const nextSpace = sps.find((s) => s.id === nextId);
  const allAwake = new Set<string>();
  for (const t of Object.values(tabs())) if (!t.sleeping) allAwake.add(panelKey(t.id));

  const placed = new Set<string>();
  const groups: Tree[] = [];
  const template = nextSpace?.arrangement ?? null;
  if (template) {
    for (const groupKeys of template) {
      const keys = groupKeys.filter((k) => nextKeys.has(k) && !placed.has(k));
      if (keys.length) {
        keys.forEach((k) => placed.add(k));
        groups.push({ type: "tabs", panels: keys, activeIndex: 0 });
      }
    }
  }
  // incoming tabs not in template go into first group (or new one)
  const rest = [...nextKeys].filter((k) => !placed.has(k));
  if (rest.length) {
    if (groups.length) groups[0].panels.push(...rest);
    else groups.push({ type: "tabs", panels: rest, activeIndex: 0 });
  }
  // parking: everything awake not placed (other spaces' tabs) — invisible panels keep webviews alive
  const parked = [...allAwake].filter((k) => !placed.has(k) && !rest.includes(k));
  if (parked.length) groups.push({ type: "tabs", panels: parked, activeIndex: 0 });
  // tool panels the user dragged into the center must survive the rebuild
  const strays: string[] = [];
  walkNodes(centerOf(l), (n) => {
    if (n.type === "tabs") {
      for (const k of n.panels ?? []) {
        if (TOOL_PANELS.has(k)) strays.push(k);
      }
    }
  });
  if (strays.length) groups.push({ type: "tabs", panels: strays, activeIndex: 0 });
  // ensure at least one group exists so center never vanishes
  if (!groups.length) groups.push({ type: "tabs", panels: [], activeIndex: 0 });

  const center: Tree =
    groups.length === 1
      ? groups[0]
      : { type: "split", axis: "horizontal", children: groups, sizes: groups.map(() => null) };

  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  (copy as any).center = center;
  layout.set(copy);
  spaces.set(sps);
  activeSpaceId.set(nextId);
  focusedGroupId.set(null);
  scheduleSave();
}

export function createSpace(name: string, icon: string) {
  const sp: Space = { id: newId(), name, icon, arrangement: null };
  spaces.set([...spaces(), sp]);
  scheduleSave();
  return sp.id;
}

// ---------- favorites ----------

export function addFavorite(url: string, title: string) {
  // dedupe by url
  for (const t of Object.values(tabs())) {
    if (t.kind === "favorite" && t.url === url) return t.id;
  }
  const id = newId();
  const ent: TabEntity = {
    id, url, title, kind: "favorite", spaceId: activeSpaceId(), sleeping: true, scrollY: 0, lastActiveAt: 0,
  };
  tabs.set({ ...tabs(), [id]: ent });
  scheduleSave();
  return id;
}

export function removeFavorite(id: string) {
  const t = tabs()[id];
  if (!t || t.kind !== "favorite") return;
  const l = layout();
  if (l) layout.set(withPanelRemoved(l, panelKey(id)));
  const m = { ...tabs() };
  delete m[id];
  tabs.set(m);
  scheduleSave();
}

// ---------- auto sleep ----------

const AUTO_SLEEP_MS = 30 * 60 * 1000;

export function startAutoSleep() {
  const tick = () => {
    const now = Date.now();
    const l = layout();
    if (!l) return;
    // active browser keys across all groups (the displayed tab of each group is active)
    const activeKeys = new Set<string>();
    for (const g of allGroupsInCenter(l)) {
      const keys = (g.panels ?? []) as string[];
      const idx = Math.min(g.activeIndex ?? 0, keys.length - 1);
      if (keys[idx]) activeKeys.add(keys[idx]);
    }
    for (const t of Object.values(tabs())) {
      if (t.sleeping || t.kind !== "normal") continue;
      if (!t.lastActiveAt) continue;
      if (activeKeys.has(panelKey(t.id))) continue;
      if (now - t.lastActiveAt > AUTO_SLEEP_MS) sleepTab(t.id);
    }
  };
  const loop = () => {
    tick();
    setTimeout(loop, 60_000);
  };
  setTimeout(loop, 60_000);
}
