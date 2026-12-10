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
  // stable position in the vertical list: never changes on activation, only on explicit reorder
  order: number;
  // the page's icon URL, reported by the injected script; "" when unknown
  favicon: string;
}

export interface Space {
  id: string;
  name: string;
  icon: string;
  // arrangement template: ordered viewport groups, each an ordered list of tab panel keys
  arrangement: string[][] | null;
}

export type Tree = any;

export const tabs = signal<Record<string, TabEntity>>({});
export const spaces = signal<Space[]>([]);
export const activeSpaceId = signal<string>("");
export const layout = signal<DockAreaLayout | null>(null);
export const focusedGroupId = signal<number | null>(null);
export const booted = signal(false);

export const panelKey = (tabId: string) => `tab:${tabId}`;
export const tabIdOf = (key: string) => (key.startsWith("tab:") ? key.slice(4) : null);

let seq = 1;
const newId = () => `${Date.now().toString(36)}-${seq++}`;

let orderSeq = 1;
const newOrder = () => orderSeq++;
function seedOrderSeq() {
  for (const t of Object.values(tabs())) if ((t.order ?? 0) >= orderSeq) orderSeq = t.order + 1;
}

// dock node ids: the area keeps ids it is given and only assigns missing ones internally,
// but those assignments never reach the controlled layout the app holds — so ids are allocated here.
let nodeSeq = 1;
export const newNodeId = () => nodeSeq++;

// give every node without an id a fresh one, and move the allocator past the tree's maximum.
function ensureNodeIds(l: DockAreaLayout) {
  let max = 0;
  const scan = (node: Tree) => {
    if (!node) return;
    if (typeof node.id === "number") max = Math.max(max, node.id);
    if (node.type === "split") for (const c of node.children ?? []) scan(c);
  };
  scan((l as any).center);
  for (const edge of ["left", "right", "bottom"] as const) scan((l as any)[edge]?.layout);
  if (max >= nodeSeq) nodeSeq = max + 1;
  const fill = (node: Tree) => {
    if (!node) return;
    if (typeof node.id !== "number") node.id = newNodeId();
    if (node.type === "split") for (const c of node.children ?? []) fill(c);
  };
  fill((l as any).center);
  for (const edge of ["left", "right", "bottom"] as const) fill((l as any)[edge]?.layout);
}

// ---------- layout tree utilities ----------

function walkNodes(node: Tree, fn: (n: Tree, parent: Tree | null) => void, parent: Tree | null = null) {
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
function withPanelInserted(l: DockAreaLayout, groupId: number, key: string): DockAreaLayout {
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

function withPanelRemoved(l: DockAreaLayout, key: string): DockAreaLayout {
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
function extractArrangement(l: DockAreaLayout | null, keys: Set<string>): string[][] {
  const out: string[][] = [];
  for (const g of allGroupsInCenter(l)) {
    const mine = (g.panels ?? []).filter((p: string) => keys.has(p));
    if (mine.length) out.push(mine);
  }
  return out;
}

// ---------- panel visibility ----------

const TOOL_PANELS = new Set(["tabs", "favorites", "extensions"]);

function isBrowserPanel(key: string) {
  return key.startsWith("tab:");
}

// a browser tab is visible if it belongs to the active space or is a favorite (and awake)
function panelVisible(key: string): boolean {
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
function awakeKeysOfSpace(spaceId: string): Set<string> {
  const s = new Set<string>();
  for (const t of Object.values(tabs())) {
    if (t.sleeping) continue;
    if (t.kind === "favorite" || t.spaceId === spaceId) s.add(panelKey(t.id));
  }
  return s;
}

// ---------- persistence ----------

const SAVE_KEY = "kumiko-state-v4";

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

async function loadState(): Promise<Persisted | null> {
  try {
    const raw = await Storage.getItem(SAVE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function bootstrap() {
  console.log("bootstrap: start");
  const saved = await loadState();
  console.log("bootstrap: loaded", saved ? "saved state" : "fresh");
  if (saved && saved.spaces?.length) {
    const loaded = saved.tabs ?? {};
    {
      const entries = Object.values(loaded).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.lastActiveAt - b.lastActiveAt);
      let needs = false;
      for (const t of entries) if (typeof t.order !== "number") needs = true;
      if (needs) {
        let i = 1;
        for (const t of entries) t.order = i++;
      }
    }
    tabs.set(loaded);
    seedOrderSeq();
    spaces.set(saved.spaces);
    activeSpaceId.set(saved.activeSpaceId || saved.spaces[0].id);
    if (saved.layout) ensureNodeIds(saved.layout);
    layout.set(saved.layout ?? null);
  } else {
    const sp: Space = { id: newId(), name: "Main", icon: "🏠", arrangement: null };
    spaces.set([sp]);
    activeSpaceId.set(sp.id);
    seedFavorites(sp.id);
    layout.set(null); // App builds the default layout
  }
  booted.set(true);
  console.log("bootstrap: booted");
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
    m[id] = { id, url, title, kind: "favorite", spaceId, sleeping: true, scrollY: 0, lastActiveAt: 0, order: newOrder(), favicon: "" };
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

function openTabInGroup(tabId: string, groupId: number | null) {
  const l = layout();
  if (!l) return;
  const key = panelKey(tabId);
  if (groupId != null) {
    layout.set(withPanelInserted(l, groupId, key));
    focusedGroupId.set(groupId);
  } else {
    // no usable group: create one in the center, preserving any existing center as a sibling
    const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
    const g: any = { type: "tabs", id: newNodeId(), panels: [key], activeIndex: 0 };
    const cur = (copy as any).center;
    if (cur && allGroupsInCenter(copy).length > 0) {
      (copy as any).center = { type: "split", id: newNodeId(), axis: "horizontal", children: [g, cur], sizes: [null, null] };
    } else {
      (copy as any).center = { type: "split", id: newNodeId(), axis: "horizontal", children: [g], sizes: [null] };
    }
    layout.set(copy);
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
    order: newOrder(),
    favicon: "",
  };
  tabs.set({ ...tabs(), [id]: ent });
  if (opts.activate !== false) {
    openTabInGroup(id, targetGroupId());
  }
  scheduleSave();
  return id;
}

// recently closed tabs, newest last; reopening pops one back into place
export interface ClosedTab {
  url: string;
  title: string;
  favicon: string;
  order: number;
  spaceId: string;
}
export const closedStack = signal<ClosedTab[]>([]);

export function closeTab(id: string) {
  const t = tabs()[id];
  if (!t) return;
  if (t.kind !== "normal") return; // pinned/favorites cannot close
  const l = layout();
  if (l) layout.set(withPanelRemoved(l, panelKey(id)));
  const m = { ...tabs() };
  delete m[id];
  tabs.set(m);
  closedStack.set([...closedStack().slice(-24), { url: t.url, title: t.title, favicon: t.favicon, order: t.order, spaceId: t.spaceId }]);
  scheduleSave();
}

// restores the most recently closed tab at its original order position
export function reopenClosedTab(): string | null {
  const stack = closedStack();
  const c = stack[stack.length - 1];
  if (!c) return null;
  closedStack.set(stack.slice(0, -1));
  const id = newId();
  // reopens into the space the user is looking at; keeps the original
  // order position unless a living tab already holds it
  const taken = Object.values(tabs()).some((t) => t.order === c.order);
  const ent: TabEntity = {
    id, url: c.url, title: c.title, kind: "normal", spaceId: activeSpaceId(),
    sleeping: false, scrollY: 0, lastActiveAt: Date.now(),
    order: taken ? Math.max(0, ...Object.values(tabs()).map((t) => t.order)) + 1 : c.order,
    favicon: c.favicon,
  };
  tabs.set({ ...tabs(), [id]: ent });
  openTabInGroup(id, targetGroupId());
  scheduleSave();
  return id;
}

export function sleepTab(id: string) {
  const t = tabs()[id];
  if (!t || t.sleeping) return;
  const l = layout();
  if (l) layout.set(withPanelRemoved(l, panelKey(id)));
  updateTab(id, { sleeping: true });
}

function wakeTab(id: string) {
  const t = tabs()[id];
  if (!t) return;
  updateTab(id, { sleeping: false });
  openTabInGroup(id, targetGroupId());
}


// insert a fresh group holding `key` beside the group `groupId`, along axis ("horizontal" = left/right, "vertical" = above/below).
// `after` places the new group after (right/below) or before (left/above) the target.
// returns the new layout, or null when the group is not in the center.
function withGroupSplitBeside(l: DockAreaLayout, groupId: number, key: string, axis: "horizontal" | "vertical", after: boolean = true): DockAreaLayout | null {
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  const newGroup: Tree = { type: "tabs", id: newNodeId(), panels: [key], activeIndex: 0 };
  let done = false;
  const visit = (node: Tree, parent: Tree | null, indexInParent: number): void => {
    if (done || !node) return;
    if (node.type === "tabs" && node.id === groupId) {
      const at = indexInParent + (after ? 1 : 0);
      if (parent && parent.type === "split" && parent.axis === axis) {
        parent.children.splice(at, 0, newGroup);
        if (Array.isArray(parent.sizes)) parent.sizes.splice(at, 0, null);
      } else if (parent) {
        const wrapper: Tree = after
          ? { type: "split", id: newNodeId(), axis, children: [node, newGroup], sizes: [null, null] }
          : { type: "split", id: newNodeId(), axis, children: [newGroup, node], sizes: [null, null] };
        parent.children[indexInParent] = wrapper;
      } else {
        (copy as any).center = after
          ? { type: "split", id: newNodeId(), axis, children: [node, newGroup], sizes: [null, null] }
          : { type: "split", id: newNodeId(), axis, children: [newGroup, node], sizes: [null, null] };
      }
      done = true;
      return;
    }
    if (node.type === "split") {
      (node.children ?? []).forEach((c: Tree, i: number) => visit(c, node, i));
    }
  };
  visit((copy as any).center, null, 0);
  return done ? copy : null;
}

// move a tab into a NEW group split off the target group's side ("left" | "right" | "top" | "bottom").
// favorites reorder among themselves only; the panel shows them across spaces
export function reorderFavorites(moverIds: string[], insertIndex: number) {
  if (!moverIds.length) return;
  const moverSet = new Set(moverIds);
  const rowsAll = Object.values(tabs())
    .filter((t) => t.kind === "favorite")
    .sort((a, b) => a.order - b.order);
  const stationary = rowsAll.filter((t) => !moverSet.has(t.id));
  const movers = rowsAll.filter((t) => moverSet.has(t.id));
  const idx = Math.max(0, Math.min(insertIndex, stationary.length));
  const prev = stationary[idx - 1]?.order;
  const next = stationary[idx]?.order;
  const STEP = 0.001;
  movers.forEach((m, i) => {
    let order: number;
    if (prev != null && next != null) order = prev + ((next - prev) * (i + 1)) / (movers.length + 1);
    else if (prev != null) order = prev + STEP * (i + 1);
    else if (next != null) order = next - STEP * (movers.length - i);
    else return;
    if (order !== m.order) updateTab(m.id, { order });
  });
  scheduleSave();
}

// a favorite dragged back into the vertical list becomes a normal tab at that
// position, awake in the focused viewport
export function convertToNormal(id: string, insertIndex: number) {
  const t = tabs()[id];
  if (!t || t.kind !== "favorite") return;
  const normalsAll = Object.values(tabs())
    .filter((x) => x.kind === "normal" && x.spaceId === activeSpaceId())
    .sort((a, b) => a.order - b.order);
  const idx = Math.max(0, Math.min(insertIndex, normalsAll.length));
  const prev = normalsAll[idx - 1]?.order;
  const next = normalsAll[idx]?.order;
  let order: number;
  if (prev != null && next != null) order = (prev + next) / 2;
  else if (prev != null) order = prev + 0.001;
  else if (next != null) order = next - 0.001;
  else order = 1;
  updateTab(id, { kind: "normal", sleeping: false, spaceId: activeSpaceId(), order, lastActiveAt: Date.now() } as any);
  openTabInGroup(id, targetGroupId());
  scheduleSave();
}

// remove empty tab groups and single-child splits, bottom-up
function pruneTree(node: any): any {
  if (!node) return null;
  if (node.type === "tabs") return (node.panels ?? []).length ? node : null;
  if (node.type === "split") {
    const kids = (node.children ?? []).map(pruneTree).filter(Boolean);
    if (!kids.length) return null;
    if (kids.length === 1) return kids[0];
    node.children = kids;
    node.sizes = kids.map((_: any, i: number) => node.sizes?.[i] ?? null);
    return node;
  }
  return node;
}

// reorder rows inside their section: movers keep their relative order and
// are distributed into the fractional order gap at insertIndex, which counts
// only the stationary rows (as the drag hit-test does).
export function reorderRowsWithinSection(moverIds: string[], insertIndex: number) {
  if (!moverIds.length) return;
  const kind = tabs()[moverIds[0]]?.kind;
  if (!kind) return;
  const moverSet = new Set(moverIds);
  const rowsAll = Object.values(tabs())
    .filter((t) => t.kind === kind && t.spaceId === activeSpaceId())
    .sort((a, b) => a.order - b.order);
  const stationary = rowsAll.filter((t) => !moverSet.has(t.id));
  const movers = rowsAll.filter((t) => moverSet.has(t.id));
  const idx = Math.max(0, Math.min(insertIndex, stationary.length));
  const prev = stationary[idx - 1]?.order;
  const next = stationary[idx]?.order;
  const STEP = 0.001;
  movers.forEach((m, i) => {
    let order: number;
    if (prev != null && next != null) order = prev + ((next - prev) * (i + 1)) / (movers.length + 1);
    else if (prev != null) order = prev + STEP * (i + 1);
    else if (next != null) order = next - STEP * (movers.length - i);
    else return;
    if (order !== m.order) updateTab(m.id, { order });
  });
  scheduleSave();
}

// merge every panel of `sourceId` into the first other center group, then
// collapse the emptied group out of the tree — the inverse of splitting.
export function unsplitGroup(sourceId: number): boolean {
  const l = layout();
  if (!l) return false;
  const groups = allGroupsInCenter(l);
  const source = groups.find((g) => g.id === sourceId);
  const target = groups.find((g) => g.id !== sourceId);
  if (!source || !target) return false;
  let next: DockAreaLayout = JSON.parse(JSON.stringify(l));
  for (const key of [...(source.panels ?? [])]) {
    next = withPanelRemoved(next, key);
    next = withPanelInserted(next, target.id as number, key);
  }
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(next));
  (copy as any).center = pruneTree((copy as any).center);
  layout.set(copy);
  focusedGroupId.set(target.id as number);
  scheduleSave();
  return true;
}

export function moveTabToSplit(id: string, groupId: number, side: "left" | "right" | "top" | "bottom") {
  const t = tabs()[id];
  if (!t) return;
  const key = panelKey(id);
  let l = layout();
  if (!l) return;
  const cur = findGroupOfPanel(centerOf(l), key);
  // meaningless when the tab is alone in the target group already
  if (cur && cur.id === groupId && (cur.panels ?? []).filter((p: string) => p !== key).length === 0) return;
  if (cur) l = withPanelRemoved(l, key);
  const axis = side === "left" || side === "right" ? "horizontal" : "vertical";
  const after = side === "right" || side === "bottom";
  const next = withGroupSplitBeside(l, groupId, key, axis, after);
  if (!next) return;
  layout.set(next);
  updateTab(id, { sleeping: false, lastActiveAt: Date.now() });
  scheduleSave();
}

// split the viewport showing `tabId`: a fresh empty tab opens in a new group beside it.
// returns the new tab id, or null when the source group is missing.
export function splitViewportWithNewTab(tabId: string, axis: "horizontal" | "vertical"): string | null {
  const l = layout();
  if (!l) return null;
  const grp = findGroupOfPanel(centerOf(l), panelKey(tabId));
  if (!grp) return null;
  const id = createTab("", { activate: false });
  const next = withGroupSplitBeside(l, grp.id, panelKey(id), axis);
  if (!next) return null;
  layout.set(next);
  updateTab(id, { sleeping: false, lastActiveAt: Date.now() });
  scheduleSave();
  return id;
}

// move a tab into the given group (from another group, or wake+place when sleeping/unplaced), and activate it there.
export function moveTabToGroup(id: string, groupId: number) {
  const t = tabs()[id];
  if (!t) return;
  const key = panelKey(id);
  let l = layout();
  if (!l) return;
  // already active in that group: nothing to do
  const cur = findGroupOfPanel(centerOf(l), key);
  if (cur && cur.id === groupId) {
    activateTab(id);
    return;
  }
  if (cur) l = withPanelRemoved(l, key);
  layout.set(withPanelInserted(l, groupId, key));
  focusedGroupId.set(groupId);
  updateTab(id, { sleeping: false, lastActiveAt: Date.now() });
  scheduleSave();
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
    openTabInGroup(id, targetGroupId());
  }
}


// open urls as new tabs inserted right below `afterId`'s position in the list order
// (or at the end when afterId is null). urls must already be validated. returns the last id.
export function createTabsBelow(urls: string[], afterId: string | null): string | null {
  if (!urls.length) return null;
  const at = afterId ? tabs()[afterId] : null;
  let order = at ? at.order : 0;
  if (!at) {
    for (const t of Object.values(tabs())) order = Math.max(order, t.order);
  }
  const step = 0.001; // fractional insertion keeps every other order untouched
  let last: string | null = null;
  urls.forEach((u, i) => {
    const id = newId();
    const ent: TabEntity = {
      id, url: u, title: "", kind: "normal", spaceId: activeSpaceId(),
      sleeping: false, scrollY: 0, lastActiveAt: Date.now(),
      order: at ? order + step * (i + 1) : order + 1 + i,
      favicon: "",
    };
    tabs.set({ ...tabs(), [id]: ent });
    last = id;
  });
  if (last) openTabInGroup(last, targetGroupId());
  scheduleSave();
  return last;
}

// lines of a clipboard text that are web urls; anything else is rejected
export function urlsOfClipboardText(text: string): string[] {
  return text.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^https?:\/\/\S+$/.test(s));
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
        groups.push({ type: "tabs", id: newNodeId(), panels: keys, activeIndex: 0 });
      }
    }
  }
  // incoming tabs not in template go into first group (or new one)
  const rest = [...nextKeys].filter((k) => !placed.has(k));
  if (rest.length) {
    if (groups.length) groups[0].panels.push(...rest);
    else groups.push({ type: "tabs", id: newNodeId(), panels: rest, activeIndex: 0 });
  }
  // parking: everything awake not placed (other spaces' tabs) — invisible panels keep webviews alive
  const parked = [...allAwake].filter((k) => !placed.has(k) && !rest.includes(k));
  if (parked.length) groups.push({ type: "tabs", id: newNodeId(), panels: parked, activeIndex: 0 });
  // tool panels the user dragged into the center must survive the rebuild
  const strays: string[] = [];
  walkNodes(centerOf(l), (n) => {
    if (n.type === "tabs") {
      for (const k of n.panels ?? []) {
        if (TOOL_PANELS.has(k)) strays.push(k);
      }
    }
  });
  if (strays.length) groups.push({ type: "tabs", id: newNodeId(), panels: strays, activeIndex: 0 });
  // ensure at least one group exists so center never vanishes
  if (!groups.length) groups.push({ type: "tabs", id: newNodeId(), panels: [], activeIndex: 0 });

  const center: Tree = { type: "split", id: newNodeId(), axis: "horizontal", children: groups, sizes: groups.map(() => null) };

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

// turn a live tab into a favorite: it leaves its viewport and goes to sleep
// in the favorites panel. a favorite of the same url already existing swallows it.
export function convertToFavorite(id: string) {
  const t = tabs()[id];
  if (!t || t.kind !== "normal") return;
  const dup = Object.values(tabs()).find((x) => x.kind === "favorite" && x.url === t.url);
  const l = layout();
  if (l) layout.set(withPanelRemoved(l, panelKey(id)));
  if (dup) {
    const m = { ...tabs() };
    delete m[id];
    tabs.set(m);
  } else {
    updateTab(id, { kind: "favorite", sleeping: true } as any);
  }
  scheduleSave();
}

function addFavorite(url: string, title: string) {
  // dedupe by url
  for (const t of Object.values(tabs())) {
    if (t.kind === "favorite" && t.url === url) return t.id;
  }
  const id = newId();
  const ent: TabEntity = {
    id, url, title, kind: "favorite", spaceId: activeSpaceId(), sleeping: true, scrollY: 0, lastActiveAt: 0, order: newOrder(), favicon: "",
  };
  tabs.set({ ...tabs(), [id]: ent });
  scheduleSave();
  return id;
}

function removeFavorite(id: string) {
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
