// kumiko operations: every mutation of tabs, spaces and the dock layout.
// the entities and root signals live in ./state (a leaf), pure tree
// operations in ./tree, save/load in ./persist — this module is the verbs.
import { walkNodes, centerOf, findGroupOfPanel, allGroupsInCenter, withPanelInserted, withPanelAppended, withPanelRemoved, extractArrangement, isBrowserPanel, Tree } from "./tree";
import {
  TabEntity, Space, TabKind, TabLoadError, tabs, tabLoadErrors, spaces, activeSpaceId, layout, focusedGroupId, booted, panelsOptions,
  isIncognitoTab, panelKey, tabIdOf, newId, newOrder, newNodeId, panelVisible, awakeKeysOfSpace, TOOL_PANELS, newTabLoadErrorNonce,
  closedStack, touchTabMru, forgetTabMru, mruFocusCandidate,
} from "./state";
import { scheduleSave, bootstrap } from "./persist";
import { downloadingTabs } from "./downloads";
import { clearTabMedia, mediaPlayingTabs } from "./media";
import { autoSleepDueIds } from "./autosleep";
import { history, recordVisit, updateVisitTitle } from "./history";
import { nextSearchEngine, searchEngine, type SearchEngineId } from "./searchengine";
import { contentBlockingEnabled } from "./contentblocking";
import { canonicalSiteKey, siteZoomAtBirth, siteZoomForUrl, rememberSiteZoom } from "./sitesettings";
import { nextPageZoom, pageZoomOf, type PageZoomCommand } from "./zoom";
import type { DockAreaLayout } from "nsh/base";

// consumers keep a single import site: the domain modules re-export through here
export { centerOf, findGroupOfPanel, allGroupsInCenter, isBrowserPanel };
export type { Tree };
export {
  tabs, tabLoadErrors, spaces, activeSpaceId, layout, focusedGroupId, booted, panelKey, tabIdOf,
  newNodeId, panelsOptions, scheduleSave, bootstrap, closedStack, touchTabMru, history,
};
export type { TabEntity, Space, TabKind, TabLoadError };

// ---------- settings operations ----------

function setSearchEngine(next: SearchEngineId) {
  if (next === searchEngine()) return;
  searchEngine.set(next);
  scheduleSave();
}

// the palette's single settings row cycles the presets; each pick is saved
// with the regular session-state write rather than a settings-side channel
export function cycleSearchEngine(): SearchEngineId {
  const next = nextSearchEngine();
  setSearchEngine(next);
  return next;
}

// the palette row is a boolean rather than a cycle; live webviews receive the
// prop, and the caller reloads the focused tab because WebKit rule-list changes
// affect future resource loads/navigations rather than already-loaded resources
export function toggleContentBlocking(): boolean {
  const next = !contentBlockingEnabled();
  contentBlockingEnabled.set(next);
  scheduleSave();
  return next;
}

// changing zoom is a tab mutation plus a full-origin memory write. inherited
// zoom itself never writes memory, so applying a stored level cannot feed back
// into the store as a fresh user choice.
export function zoomTab(id: string, command: PageZoomCommand) {
  const t = tabs()[id];
  if (!t) return;
  const zoom = nextPageZoom(t.zoom, command);
  updateTab(id, { zoom });
  rememberSiteZoom(t.url, zoom, isIncognitoTab(t));
}

function birthZoomPatch(url: string, incognito: boolean): Pick<TabEntity, "zoom"> {
  const zoom = siteZoomAtBirth(url, incognito);
  return zoom === 1 ? {} : { zoom };
}

function zoomAfterNavigation(t: TabEntity, nextUrl: string): number {
  const from = canonicalSiteKey(t.url);
  const to = canonicalSiteKey(nextUrl);
  if (from !== null && from === to) return pageZoomOf(t.zoom);
  if (isIncognitoTab(t)) return 1;
  return siteZoomForUrl(nextUrl) ?? 1;
}

function patchWithNavigationZoom(t: TabEntity, patch: Partial<Omit<TabEntity, "id" | "incognito">>) {
  if (typeof patch.url !== "string" || patch.url === t.url || typeof patch.zoom === "number") return patch;
  const inherited = zoomAfterNavigation(t, patch.url);
  return inherited === pageZoomOf(t.zoom) ? patch : { ...patch, zoom: inherited };
}

// ---------- tab operations ----------
// NOTE: layout mutations happen through the layout signal; App passes it to DockArea.

// Every error instance receives a fresh nonce here, at the point its runtime
// state is created. A retry that fails again is a new error instance and
// therefore a new nonce; the consumed nonce of the previous page cannot be
// replayed against it.
export function setTabLoadError(id: string, error: Omit<TabLoadError, "nonce">): TabLoadError | null {
  if (!tabs()[id]) return null;
  const stored: TabLoadError = { ...error, nonce: newTabLoadErrorNonce() };
  tabLoadErrors.set({ ...tabLoadErrors(), [id]: stored });
  return stored;
}

// Validates and consumes the bearer nonce of the tab's live error state.
// Exact string equality is required; missing, malformed, stale or replayed
// nonces are ignored silently. The mutation is deliberately in place: the
// nonce is a non-rendered capability, and publishing a state update here would
// regenerate/reload the error HTML in the instant before the commanded retry
// navigation starts. The error details themselves remain immutable UI state.
export function consumeTabLoadErrorNonce(id: string, nonce: unknown): TabLoadError | null {
  const error = tabLoadErrors()[id];
  if (!error?.nonce || typeof nonce !== "string" || nonce !== error.nonce) return null;
  const consumed = { ...error };
  error.nonce = null;
  return consumed;
}

export function clearTabLoadError(id: string) {
  if (!(id in tabLoadErrors())) return;
  const next = { ...tabLoadErrors() };
  delete next[id];
  tabLoadErrors.set(next);
}

// incognito and id are birth identity, not mutable tab state.
export function updateTab(id: string, patch: Partial<Omit<TabEntity, "id" | "incognito">>) {
  const t = tabs()[id];
  if (!t) return;
  const nextUrl = typeof patch.url === "string" ? patch.url : null;
  const urlChanged = nextUrl !== null && nextUrl !== t.url;
  const nextPatch = patchWithNavigationZoom(t, patch);
  tabs.set({ ...tabs(), [id]: { ...t, ...nextPatch } });
  if (urlChanged) {
    clearTabLoadError(id);
    recordVisit(id, nextUrl, patch.title ?? t.title, t.spaceId);
  } else if (typeof patch.title === "string") {
    updateVisitTitle(id, t.url, patch.title);
  }
  scheduleSave();
}

// on screen in some viewport right now (each split group has one active panel)
export function tabOnScreen(tabId: string): boolean {
  const l = layout();
  if (!l) return false;
  const key = panelKey(tabId);
  return allGroupsInCenter(l).some((g) => (g.panels ?? [])[(g.activeIndex ?? 0)] === key);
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

// active browser tab id of the focused viewport group, shared by keyboard
// commands and command-palette actions
export function focusedActiveTabId(): string | null {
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
  touchTabMru(tabId);
  updateTab(tabId, { sleeping: false, lastActiveAt: Date.now() });
  scheduleSave();
}

export function createTab(url: string, opts: { kind?: TabKind; spaceId?: string; activate?: boolean; incognito?: boolean } = {}) {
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
    incognito: opts.incognito === true,
    ...birthZoomPatch(url, opts.incognito === true),
  };
  tabs.set({ ...tabs(), [id]: ent });
  recordVisit(id, url, "", spaceId);
  if (opts.activate !== false) {
    openTabInGroup(id, targetGroupId());
  }
  scheduleSave();
  return id;
}

// a url activated inside web content (link click, window.open, the page's
// context menu): opens as a new tab of the source tab's space, placed in the
// group the source panel sits in — the clicked webview is not necessarily the
// focused one, so targetGroupId() alone would pick the wrong group.
// background appends the panel without activating it.
export function openUrlInNewTab(url: string, sourceTabId: string, opts: { background?: boolean } = {}): string | null {
  const source = tabs()[sourceTabId];
  if (!source) return null;
  const id = createTab(url, { activate: false, spaceId: source.spaceId, incognito: isIncognitoTab(source) });
  const l = layout();
  const grp = l ? findGroupOfPanel(centerOf(l), panelKey(sourceTabId)) : null;
  const groupId = grp ? (grp.id as number) : targetGroupId();
  if (opts.background && groupId != null && l) {
    layout.set(withPanelAppended(l, groupId, panelKey(id)));
  } else {
    openTabInGroup(id, groupId);
  }
  return id;
}

// the panel is the one on screen in its center group right now
function panelOnScreen(l: DockAreaLayout | null, key: string): boolean {
  const grp = l ? findGroupOfPanel(centerOf(l), key) : null;
  return !!grp && panelVisible(key) && (grp.panels ?? [])[grp.activeIndex ?? 0] === key;
}

// after the on-screen tab closes, focus goes to the most recently used tab
// still usable in the active space; nothing happens when there is none
function focusMruAfterClose(closedId: string, wasActive: boolean) {
  if (!wasActive) return;
  const next = mruFocusCandidate(activeSpaceId(), closedId);
  if (next) activateTab(next);
}

function rememberClosedTab(t: TabEntity) {
  if (t.incognito) return;
  closedStack.set([...closedStack().slice(-24), { url: t.url, title: t.title, favicon: t.favicon, order: t.order, spaceId: t.spaceId }]);
}

// entity teardown once a closing normal tab's panel is already out of the
// layout: closeTab removes the panel itself, the dock UI's remove path has
// DockArea do it — both end here so the closed stack and the runtime
// bookkeeping never diverge
export function finalizeClosedTab(id: string) {
  const t = tabs()[id];
  if (!t || t.kind !== "normal") return;
  forgetTabMru(id);
  clearTabMedia(id);
  clearTabLoadError(id);
  const m = { ...tabs() };
  delete m[id];
  tabs.set(m);
  rememberClosedTab(t);
  scheduleSave();
}

export function closeTab(id: string) {
  const t = tabs()[id];
  if (!t || t.kind !== "normal") return; // pinned/favorites cannot close
  const l = layout();
  const wasActive = panelOnScreen(l, panelKey(id));
  if (l) layout.set(withPanelRemoved(l, panelKey(id)));
  finalizeClosedTab(id);
  focusMruAfterClose(id, wasActive);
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
    ...birthZoomPatch(c.url, false),
  };
  tabs.set({ ...tabs(), [id]: ent });
  recordVisit(id, c.url, c.title, ent.spaceId);
  openTabInGroup(id, targetGroupId());
  scheduleSave();
  return id;
}

// pin flips a tab between the normal and pinned sections of its space;
// favorites are global and untouched. order and spaceId are preserved.
export function togglePin(id: string) {
  const t = tabs()[id];
  if (!t || t.kind === "favorite") return;
  updateTab(id, { kind: t.kind === "pinned" ? "normal" : "pinned" });
}

// close every normal tab of the active space except the kept ids;
// pinned and favorite tabs are never touched
export function closeOtherTabs(keepIds: Set<string>) {
  const sid = activeSpaceId();
  for (const t of Object.values(tabs())) {
    if (t.kind === "normal" && t.spaceId === sid && !keepIds.has(t.id)) closeTab(t.id);
  }
}

export function sleepTab(id: string) {
  const t = tabs()[id];
  if (!t || t.sleeping) return;
  const l = layout();
  if (l) layout.set(withPanelRemoved(l, panelKey(id)));
  clearTabMedia(id);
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
  touchTabMru(id);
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
  const id = createTab("", { activate: false, incognito: isIncognitoTab(tabs()[tabId]) });
  const next = withGroupSplitBeside(l, grp.id, panelKey(id), axis);
  if (!next) return null;
  layout.set(next);
  touchTabMru(id);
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
  touchTabMru(id);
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
    touchTabMru(id);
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
      incognito: isIncognitoTab(at),
      ...birthZoomPatch(u, isIncognitoTab(at)),
    };
    tabs.set({ ...tabs(), [id]: ent });
    recordVisit(id, u, "", ent.spaceId);
    last = id;
  });
  if (last) openTabInGroup(last, targetGroupId());
  scheduleSave();
  return last;
}

// duplicate: a normal copy of the same page, listed right after the source
// and opened in the focused viewport
export function duplicateTab(id: string): string | null {
  const t = tabs()[id];
  if (!t) return null;
  const successor = Object.values(tabs())
    .filter((x) => x.kind === "normal" && x.spaceId === t.spaceId && x.order > t.order)
    .sort((a, b) => a.order - b.order)[0];
  const nid = newId();
  const ent: TabEntity = {
    id: nid, url: t.url, title: t.title, kind: "normal", spaceId: t.spaceId,
    sleeping: false, scrollY: 0, lastActiveAt: Date.now(),
    order: successor ? (t.order + successor.order) / 2 : t.order + 0.001,
    favicon: t.favicon,
    incognito: isIncognitoTab(t),
    ...birthZoomPatch(t.url, isIncognitoTab(t)),
  };
  tabs.set({ ...tabs(), [nid]: ent });
  recordVisit(nid, t.url, t.title, t.spaceId);
  openTabInGroup(nid, targetGroupId());
  scheduleSave();
  return nid;
}

// lines of a clipboard text that are web urls; anything else is rejected
export function urlsOfClipboardText(text: string): string[] {
  return text.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^https?:\/\/\S+$/.test(s));
}

// ---------- spaces ----------

function arrangementTemplateGroups(nextKeys: Set<string>, arrangement: string[][] | null): { groups: Tree[]; placed: Set<string> } {
  const placed = new Set<string>();
  const groups: Tree[] = [];
  if (!arrangement) return { groups, placed };
  for (const groupKeys of arrangement) {
    const keys = groupKeys.filter((k) => nextKeys.has(k) && !placed.has(k));
    if (!keys.length) continue;
    keys.forEach((k) => placed.add(k));
    groups.push({ type: "tabs", id: newNodeId(), panels: keys, activeIndex: 0 });
  }
  return { groups, placed };
}

function appendRestToFirstGroup(groups: Tree[], rest: string[]) {
  if (!rest.length) return;
  if (groups.length) groups[0].panels.push(...rest);
  else groups.push({ type: "tabs", id: newNodeId(), panels: rest, activeIndex: 0 });
}

function toolPanelStrays(l: DockAreaLayout): string[] {
  const strays: string[] = [];
  walkNodes(centerOf(l), (n) => {
    if (n.type !== "tabs") return;
    for (const k of n.panels ?? []) {
      if (TOOL_PANELS.has(k)) strays.push(k);
    }
  });
  return strays;
}

// center tree for a space becoming visible: its saved arrangement first,
// unplaced awake tabs of the space in the first group, then parking groups
// for the other awake tabs and any tool panels dragged into the center
function rebuiltCenterForSpace(l: DockAreaLayout, nextId: string, arrangement: string[][] | null): Tree {
  const nextKeys = awakeKeysOfSpace(nextId);
  const allAwake = new Set<string>();
  for (const t of Object.values(tabs())) if (!t.sleeping) allAwake.add(panelKey(t.id));

  const { groups, placed } = arrangementTemplateGroups(nextKeys, arrangement);
  // incoming tabs not in template go into first group (or new one)
  const rest = [...nextKeys].filter((k) => !placed.has(k));
  appendRestToFirstGroup(groups, rest);
  // parking: everything awake not placed (other spaces' tabs) — invisible panels keep webviews alive
  const parked = [...allAwake].filter((k) => !placed.has(k) && !rest.includes(k));
  if (parked.length) groups.push({ type: "tabs", id: newNodeId(), panels: parked, activeIndex: 0 });
  // tool panels the user dragged into the center must survive the rebuild
  const strays = toolPanelStrays(l);
  if (strays.length) groups.push({ type: "tabs", id: newNodeId(), panels: strays, activeIndex: 0 });
  // ensure at least one group exists so center never vanishes
  if (!groups.length) groups.push({ type: "tabs", id: newNodeId(), panels: [], activeIndex: 0 });
  return { type: "split", id: newNodeId(), axis: "horizontal", children: groups, sizes: groups.map(() => null) };
}

function firstTabsNode(node: Tree): Tree | null {
  let found: Tree | null = null;
  walkNodes(node, (n) => {
    if (!found && n.type === "tabs") found = n;
  });
  return found;
}

function activatePanelInTree(node: Tree, key: string): boolean {
  let found = false;
  walkNodes(node, (n) => {
    if (n.type !== "tabs") return;
    const index = (n.panels ?? []).indexOf(key);
    if (index >= 0) {
      n.activeIndex = index;
      found = true;
    }
  });
  return found;
}

function newToolGroup(key: string): Tree {
  return { type: "tabs", id: newNodeId(), panels: [key], activeIndex: 0 };
}

function openDockIfToolPanel(copy: DockAreaLayout, edge: "left" | "right" | "bottom", key: string): boolean {
  const dock = (copy as any)[edge];
  if (!dock?.layout || !activatePanelInTree(dock.layout, key)) return false;
  dock.open = true;
  if (edge === "bottom") dock.size = Math.max(typeof dock.size === "number" ? dock.size : 0, 220);
  return true;
}

function activateToolPanelInDocks(copy: DockAreaLayout, key: string): boolean {
  let found = false;
  for (const edge of ["left", "right", "bottom"] as const) {
    if (openDockIfToolPanel(copy, edge, key)) found = true;
  }
  return found;
}

function appendToToolGroup(group: Tree, key: string) {
  group.panels = (group.panels ?? []).filter((panel: string) => panel !== key);
  group.panels.push(key);
  group.activeIndex = group.panels.length - 1;
}

function openBottomToolDock(copy: DockAreaLayout, key: string) {
  const bottom = ((copy as any).bottom ??= { layout: null, size: 220, open: true });
  if (!bottom.layout) bottom.layout = newToolGroup(key);
  const group = firstTabsNode(bottom.layout);
  if (!group) bottom.layout = newToolGroup(key);
  else appendToToolGroup(group, key);
  bottom.open = true;
  bottom.size = Math.max(typeof bottom.size === "number" ? bottom.size : 0, 220);
}

// Open and activate a persistent tool panel even when the user's saved layout
// predates it. Existing placements win; a missing panel is appended to the
// bottom dock, which is opened wide enough to be useful for list rows.
export function showToolPanel(key: string): boolean {
  if (!TOOL_PANELS.has(key)) return false;
  const l = layout();
  if (!l) return false;
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  let found = activatePanelInTree((copy as any).center, key);
  if (activateToolPanelInDocks(copy, key)) found = true;
  if (!found) openBottomToolDock(copy, key);
  layout.set(copy);
  scheduleSave();
  return true;
}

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
  const nextSpace = sps.find((s) => s.id === nextId);
  const center = rebuiltCenterForSpace(l, nextId, nextSpace?.arrangement ?? null);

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

function patchSpace(spaceId: string, patch: Partial<Pick<Space, "name" | "icon">>) {
  spaces.set(spaces().map((s) => (s.id === spaceId ? { ...s, ...patch } : s)));
  scheduleSave();
}

export function renameSpace(spaceId: string, name: string) {
  const trimmed = name.trim();
  if (trimmed) patchSpace(spaceId, { name: trimmed });
}

export function setSpaceIcon(spaceId: string, icon: string) {
  const trimmed = icon.trim();
  if (trimmed) patchSpace(spaceId, { icon: trimmed });
}

function deleteTargetOf(sps: Space[], index: number): { remaining: Space[]; target: Space } {
  const remaining = sps.filter((s) => s.id !== sps[index]?.id);
  const existing = remaining[index] ?? remaining[index - 1];
  if (existing) return { remaining, target: existing };
  const target: Space = { id: newId(), name: "Main", icon: "🏠", arrangement: null };
  return { remaining: [...remaining, target], target };
}

function tabsMovedToSpace(spaceId: string, targetId: string): { nextTabs: Record<string, TabEntity>; movedAwake: boolean } {
  let movedAwake = false;
  const nextTabs: Record<string, TabEntity> = {};
  for (const [id, t] of Object.entries(tabs())) {
    if (t.kind !== "favorite" && t.spaceId === spaceId) {
      nextTabs[id] = { ...t, spaceId: targetId };
      if (!t.sleeping) movedAwake = true;
    } else {
      nextTabs[id] = t;
    }
  }
  return { nextTabs, movedAwake };
}

function arrangementAfterSpaceDelete(cur: string, nextActiveId: string, activeArrangement: string[][] | null, nextSpace: Space | undefined): string[][] | null {
  if (nextActiveId !== cur) return nextSpace?.arrangement ?? null;
  return activeArrangement?.length ? activeArrangement : nextSpace?.arrangement ?? null;
}

function rebuildAfterSpaceDelete(
  l: DockAreaLayout | null,
  cur: string,
  nextActiveId: string,
  targetId: string,
  movedAwake: boolean,
  activeArrangement: string[][] | null,
  remaining: Space[],
) {
  const shouldRebuild = nextActiveId !== cur || (movedAwake && targetId === nextActiveId);
  if (!l || !shouldRebuild) return;
  const nextSpace = remaining.find((s) => s.id === nextActiveId);
  const arrangement = arrangementAfterSpaceDelete(cur, nextActiveId, activeArrangement, nextSpace);
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  (copy as any).center = rebuiltCenterForSpace(l, nextActiveId, arrangement);
  layout.set(copy);
  focusedGroupId.set(null);
}

// delete a space without closing its tabs: normal and pinned tabs keep their
// order values and move into the next remaining space (the previous one when
// there is no next, a fresh Main space when none remains); favorites are global
export function deleteSpace(spaceId: string): boolean {
  const sps = spaces();
  const index = sps.findIndex((s) => s.id === spaceId);
  if (index < 0) return false;
  const cur = activeSpaceId();
  const { remaining, target } = deleteTargetOf(sps, index);
  const nextActiveId = remaining.some((s) => s.id === cur) ? cur : target.id;
  const l = layout();
  const activeArrangement = l && nextActiveId === cur ? extractArrangement(l, awakeKeysOfSpace(cur)) : null;
  const { nextTabs, movedAwake } = tabsMovedToSpace(spaceId, target.id);
  tabs.set(nextTabs);
  spaces.set(remaining);
  activeSpaceId.set(nextActiveId);
  rebuildAfterSpaceDelete(l, cur, nextActiveId, target.id, movedAwake, activeArrangement, remaining);
  scheduleSave();
  return true;
}

// reorder spaces within their row: the array order is the display order, and
// insertIndex counts only the stationary spaces (as the drag hit-test does)
export function reorderSpaces(spaceId: string, insertIndex: number) {
  const mover = spaces().find((s) => s.id === spaceId);
  if (!mover) return;
  const stationary = spaces().filter((s) => s.id !== spaceId);
  const idx = Math.max(0, Math.min(insertIndex, stationary.length));
  spaces.set([...stationary.slice(0, idx), mover, ...stationary.slice(idx)]);
  scheduleSave();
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
  clearTabMedia(id);
  if (dup) {
    const m = { ...tabs() };
    delete m[id];
    tabs.set(m);
  } else {
    updateTab(id, { kind: "favorite", sleeping: true } as any);
  }
  scheduleSave();
}

export function addFavorite(url: string, title: string) {
  // dedupe by url
  for (const t of Object.values(tabs())) {
    if (t.kind === "favorite" && t.url === url) return t.id;
  }
  const id = newId();
  const ent: TabEntity = {
    id, url, title, kind: "favorite", spaceId: activeSpaceId(), sleeping: true, scrollY: 0, lastActiveAt: 0, order: newOrder(), favicon: "",
    ...birthZoomPatch(url, false),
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
  clearTabMedia(id);
  const m = { ...tabs() };
  delete m[id];
  tabs.set(m);
  scheduleSave();
}

// ---------- auto sleep ----------

const AUTO_SLEEP_MS = 30 * 60 * 1000;

// the normal tabs a sleep pass would take right now: awake, idle past the
// threshold, no download in flight, no playing media, and not the panel
// actually on screen — a group's active panel counts only while panelVisible
// says it is (a parked group's index panel belongs to another space and is not showing)
export function autoSleepDue(now: number = Date.now()): string[] {
  const l = layout();
  if (!l) return [];
  const activeIds = new Set<string>();
  for (const g of allGroupsInCenter(l)) {
    const keys = (g.panels ?? []) as string[];
    const idx = Math.min(g.activeIndex ?? 0, keys.length - 1);
    const key = keys[idx];
    const id = key ? tabIdOf(key) : null;
    if (key && id && panelVisible(key)) activeIds.add(id);
  }
  return autoSleepDueIds(Object.values(tabs()), activeIds, downloadingTabs(), mediaPlayingTabs(), now, AUTO_SLEEP_MS);
}

export function startAutoSleep() {
  const loop = () => {
    for (const id of autoSleepDue()) sleepTab(id);
    setTimeout(loop, 60_000);
  };
  setTimeout(loop, 60_000);
}
