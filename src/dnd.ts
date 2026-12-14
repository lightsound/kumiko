// the drag & drop engine: responder-driven tab drags, viewport/favorites
// hit-testing, and the shifting-placeholder reorder model. rows never move with
// the pointer — the list renders in its would-be order and the overlay carries
// the dragged row, so nothing can ghost.
import { signal, type GestureResponderEvent, type ResponderGestureState, type TouchProps, type ViewRef } from "nsh";
import type { DockAreaLayout } from "nsh/base";
import {
  tabs, spaces, allGroupsInCenter, centerOf, findGroupOfPanel, panelKey, tabIdOf,
  moveTabToGroup, moveTabToSplit, convertToFavorite, convertToNormal, reorderRowsWithinSection, reorderFavorites, reorderSpaces,
} from "./store";
import type { Space } from "./store";
import { windowModels, type WindowId } from "./windows";

export interface WindowDragRegistry {
  viewportRootRefs: Map<string, ViewRef>;
  viewportProbeRefs: Map<string, ViewRef>;
  favoritesRootRef: { current: ViewRef | null };
  favoritesProbeRef: { current: ViewRef | null };
  rowRefs: Map<string, ViewRef>;
  favRefs: Map<string, ViewRef>;
  spaceRefs: Map<string, ViewRef>;
  spacesGridRootRef: { current: ViewRef | null };
  spacesGridProbeRef: { current: ViewRef | null };
}

function createWindowDragRegistry(): WindowDragRegistry {
  return {
    viewportRootRefs: new Map(),
    viewportProbeRefs: new Map(),
    favoritesRootRef: { current: null },
    favoritesProbeRef: { current: null },
    rowRefs: new Map(),
    favRefs: new Map(),
    spaceRefs: new Map(),
    spacesGridRootRef: { current: null },
    spacesGridProbeRef: { current: null },
  };
}

// every element a drag can measure belongs to exactly one window's registry.
// rows and tool panels may be duplicated by a future second window, so even a
// globally unique tab id is not a sufficient hit-testing key on its own.
export const windowDragRegistries = new Map<WindowId, WindowDragRegistry>();

export function dragRegistryForWindow(windowId: WindowId): WindowDragRegistry {
  let registry = windowDragRegistries.get(windowId);
  if (!registry) {
    registry = createWindowDragRegistry();
    windowDragRegistries.set(windowId, registry);
  }
  return registry;
}

export interface DragRect { x: number; y: number; w: number; h: number }
export interface DragTargetInfo {
  groupId: number;
  kind: "join" | "left" | "right" | "top" | "bottom" | "favorite";
  rect: DragRect; // the highlight rect, in page coordinates
}
export interface TabDragState {
  windowId: WindowId;
  tabId: string;
  title: string;
  target: DragTargetInfo | null;
  reorder: { section: string; index: number } | null;
  selectedTabIds: ReadonlySet<string>;
}
export const tabDrag = signal<TabDragState | null>(null);
const dockDragWindows = signal<ReadonlySet<WindowId>>(new Set());
const dockDragPreviewCounts = new Map<WindowId, number>();

function setDockDragActive(windowId: WindowId, active: boolean) {
  if (dockDragWindows().has(windowId) === active) return;
  const next = new Set(dockDragWindows());
  if (active) next.add(windowId);
  else next.delete(windowId);
  dockDragWindows.set(next);
}

export function dockDragActiveForWindow(windowId: WindowId): boolean {
  return dockDragWindows().has(windowId);
}

// the native dock tab drag has no JS-visible lifecycle (it is DockArea's
// internal drag, not a dnd.ts engine drag): the drag preview's mount is the
// only JS-observable evidence. the preview render scope's constructor runs
// `dockDragPreviewStarted` and registers `dockDragPreviewEnded` with
// `cleanup()`, so the active state tracks the preview's mount lifetime
// exactly. counting (not a boolean) keeps overlapping unmount-ordering
// correct: a new drag's preview can construct before the previous one's
// scope disposes.
export function dockDragPreviewStarted(windowId: WindowId) {
  const count = dockDragPreviewCounts.get(windowId) ?? 0;
  dockDragPreviewCounts.set(windowId, count + 1);
  setDockDragActive(windowId, true);
}

export function dockDragPreviewEnded(windowId: WindowId) {
  const count = dockDragPreviewCounts.get(windowId) ?? 0;
  const next = Math.max(0, count - 1);
  if (next) dockDragPreviewCounts.set(windowId, next);
  else dockDragPreviewCounts.delete(windowId);
  setDockDragActive(windowId, next > 0);
}

// the pointer position, hot path: only the floating overlay reads this, so
// rows never re-render for mere movement
export const tabDragPos = signal<{ x: number; y: number }>({ x: 0, y: 0 });

function ownedByWindow<T extends { windowId: WindowId }>(drag: T | null, windowId: WindowId): T | null {
  return drag?.windowId === windowId ? drag : null;
}

function dragContext<D extends { windowId: WindowId }, G extends { windowId: WindowId }>(
  drag: D | null,
  geometry: G | null,
  windowId: WindowId,
): { drag: D; geometry: G } | null {
  if (!drag || !geometry) return null;
  if (drag.windowId !== windowId || geometry.windowId !== windowId) return null;
  return { drag, geometry };
}

export function tabDragForWindow(windowId: WindowId): TabDragState | null {
  return ownedByWindow(tabDrag(), windowId);
}

export type DragSelection = () => ReadonlySet<string>;

// a ref callback that keeps the view registered under its id while mounted
export function registerRef(refs: Map<string, ViewRef>, id: string): (r: ViewRef | null) => void {
  return (r) => {
    if (r) refs.set(id, r);
    else refs.delete(id);
  };
}

// the rows a drag would move: the dragged row's whole selection when it is
// selected, constrained to its own section, else the row alone. the selection
// is the snapshot captured from the window where the drag started.
export function dragMovers(d: { tabId: string; selectedTabIds?: ReadonlySet<string> }): Set<string> {
  const t = tabs()[d.tabId];
  if (!t) return new Set([d.tabId]);
  const sel = d.selectedTabIds ?? new Set<string>();
  if (sel.has(d.tabId) && sel.size > 1) {
    const out = new Set<string>();
    for (const x of Object.values(tabs())) {
      if (sel.has(x.id) && x.kind === t.kind && x.spaceId === t.spaceId) out.add(x.id);
    }
    return out;
  }
  return new Set([d.tabId]);
}

function currentDragMovers(tabId: string): Set<string> {
  const current = tabDrag();
  return dragMovers(current?.tabId === tabId ? current : { tabId });
}

// measured row positions of the dragged row's section, captured at drag start
export interface RowMetric { id: string; top: number; mid: number }
interface RowMeasurements {
  metrics: RowMetric[];
  span: { top: number; bottom: number };
}
export interface GridGeometry { left: number; top: number; colPitch: number; rowPitch: number; cols: number }
export interface TabDragGeometry {
  windowId: WindowId;
  viewportRects: Map<number, DragRect>;
  rowMetrics: RowMetric[];
  rowsSpan: { top: number; bottom: number };
  minViewportX: number;
  favoritesRect: DragRect | null;
  favoriteIds: string[];
  favoriteGrid: GridGeometry;
}

interface FavoriteMeasurements {
  ids: string[];
  geo: GridGeometry;
}

const emptyGridGeometry = (): GridGeometry => ({ left: 0, top: 0, colPitch: 40, rowPitch: 32, cols: 1 });

function dragWindowSnapshot(windowId: WindowId): { layout: DockAreaLayout | null; activeSpaceId: string } {
  const win = windowModels()[windowId];
  if (win) return { layout: win.layout(), activeSpaceId: win.activeSpaceId() };
  return { layout: null, activeSpaceId: "" };
}

async function measureRegisteredRefs<T extends { id: string }>(entities: T[], refs: Map<string, ViewRef>) {
  return Promise.all(
    entities.map(async (entity) => {
      const ref = refs.get(entity.id);
      if (!ref) return null;
      try { return await ref.measure(); } catch { return null; }
    })
  );
}

async function measureRows(tabId: string, spaceId: string, refs: Map<string, ViewRef>): Promise<RowMeasurements> {
  const empty = { metrics: [], span: { top: 0, bottom: 0 } };
  const t = tabs()[tabId];
  if (!t) return empty;
  const kind = t.kind;
  const targetKind = kind === "favorite" ? "normal" : kind;
  const rows = Object.values(tabs())
    .filter((x) => x.kind === targetKind && x.spaceId === spaceId)
    .sort((a, b) => a.order - b.order);
  const ms = await measureRegisteredRefs(rows, refs);
  const tops: { id: string; top: number }[] = [];
  rows.forEach((r, i) => {
    const m = ms[i];
    if (m && m.pagePosition && isFinite(m.pagePosition.y)) tops.push({ id: r.id, top: m.pagePosition.y });
  });
  // row pitch from the first positive gap (rows are uniform), 30 as fallback
  let pitch = 30;
  for (let i = 1; i < tops.length; i++) {
    const d = tops[i].top - tops[i - 1].top;
    if (d > 8) { pitch = d; break; }
  }
  return {
    metrics: tops.map((r) => ({ ...r, mid: r.top + pitch / 2 })),
    span: {
      top: tops.length ? tops[0].top - 8 : 0,
      bottom: tops.length ? tops[tops.length - 1].top + pitch + 8 : 0,
    },
  };
}

// insertion index over the stationary rows of the section, pure arithmetic:
// rows are uniform height and the list's origin never moves during a drag, so
// the index is a function of the pointer alone — valid even while the preview
// reorders the rows live. null when the pointer is outside the list's territory
function hitTestReorder(geometry: TabDragGeometry, x: number, y: number, tabId: string): { section: string; index: number } | null {
  if (!geometry.rowMetrics.length) return null;
  if (isFinite(geometry.minViewportX) && x >= geometry.minViewportX - 2) return null;
  if (y < geometry.rowsSpan.top || y > geometry.rowsSpan.bottom) return null;
  const t = tabs()[tabId];
  if (!t) return null;
  const movers = currentDragMovers(tabId);
  const top0 = Math.min(...geometry.rowMetrics.map((r) => r.top));
  const pitch = geometry.rowMetrics.length > 1 ? geometry.rowMetrics[1].mid - geometry.rowMetrics[0].mid : 30;
  const stationaryCount = geometry.rowMetrics.filter((r) => !movers.has(r.id)).length;
  const index = Math.max(0, Math.min(stationaryCount, Math.floor((y - top0) / pitch + 0.5)));
  // dropping back home changes nothing, so the preview stays out of it:
  // home is where the stationary rows before the first mover already sit
  if (t.kind !== "favorite") {
    let home = 0;
    for (const r of geometry.rowMetrics) {
      if (movers.has(r.id)) break;
      home++;
    }
    if (index === home) return null;
    return { section: t.kind, index };
  }
  return { section: "normal", index };
}

async function measureViewports(currentLayout: DockAreaLayout | null, registry: WindowDragRegistry) {
  const out = new Map<number, DragRect>();
  if (!currentLayout) return out;
  for (const g of allGroupsInCenter(currentLayout)) {
    const keys = (g.panels ?? []) as string[];
    const active = keys[Math.min(g.activeIndex ?? 0, keys.length - 1)];
    const tid = active ? tabIdOf(active) : null;
    const ref = tid ? registry.viewportRootRefs.get(tid) : null;
    if (!ref || !tid) continue;
    try {
      const probe = registry.viewportProbeRefs.get(tid);
      if (!probe) continue;
      const [m, p] = await Promise.all([ref.measure(), probe.measure()]);
      if (m && p) {
        const w = p.pagePosition.x - m.pagePosition.x;
        const h = p.pagePosition.y - m.pagePosition.y;
        if (w > 4 && h > 4) {
          out.set(g.id, { x: m.pagePosition.x, y: m.pagePosition.y, w, h });
        }
      }
    } catch {
    }
  }
  return out;
}

function hitTestViewport(geometry: TabDragGeometry, x: number, y: number, tabId: string, currentLayout: DockAreaLayout | null): DragTargetInfo | null {
  const key = panelKey(tabId);
  for (const [groupId, r] of geometry.viewportRects) {
    if (x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) continue;
    // dropping onto the tab's own group: meaningless when it is the only panel there
    if (currentLayout) {
      const grp = findGroupOfPanel(centerOf(currentLayout), key);
      if (grp && grp.id === groupId && (grp.panels ?? []).length <= 1) return null;
    }
    const fx = (x - r.x) / r.w;
    const fy = (y - r.y) / r.h;
    // same zones as the dock area: outer 35% horizontally, then vertically; the middle joins
    let kind: DragTargetInfo["kind"] = "join";
    if (fx < 0.35) kind = "left";
    else if (fx > 0.65) kind = "right";
    else if (fy < 0.35) kind = "top";
    else if (fy > 0.65) kind = "bottom";
    let rect: DragRect;
    if (kind === "left") rect = { x: r.x, y: r.y, w: r.w / 2, h: r.h };
    else if (kind === "right") rect = { x: r.x + r.w / 2, y: r.y, w: r.w / 2, h: r.h };
    else if (kind === "top") rect = { x: r.x, y: r.y, w: r.w, h: r.h / 2 };
    else if (kind === "bottom") rect = { x: r.x, y: r.y + r.h / 2, w: r.w, h: r.h / 2 };
    else rect = { ...r };
    return { groupId, kind, rect };
  }
  return null;
}

// measure() positions are valid but sizes come out NaN, so a view's rect is
// measured as the span between its root and a probe pinned to its bottom-right
async function measureProbeRect(root: ViewRef | null, probe: ViewRef | null): Promise<DragRect | null> {
  if (!root || !probe) return null;
  try {
    const [m, p] = await Promise.all([root.measure(), probe.measure()]);
    if (!m || !p) return null;
    const w = p.pagePosition.x - m.pagePosition.x;
    const h = p.pagePosition.y - m.pagePosition.y;
    if (w > 4 && h > 4) return { x: m.pagePosition.x, y: m.pagePosition.y, w, h };
  } catch {}
  return null;
}

async function measureFavorites(registry: WindowDragRegistry): Promise<DragRect | null> {
  return measureProbeRect(registry.favoritesRootRef.current, registry.favoritesProbeRef.current);
}

function hitTestFavorites(geometry: TabDragGeometry, x: number, y: number, tabId: string): DragTargetInfo | null {
  if (!geometry.favoritesRect) return null;
  const r = geometry.favoritesRect;
  if (x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) return null;
  if (tabs()[tabId]?.kind !== "normal") return null;
  return { groupId: -1, kind: "favorite", rect: { ...r } };
}

// grid geometry for the arithmetic hit-test: origin, pitches and column count
// are invariant during a drag, so they are captured once at drag start
function deriveGridGeometry(pts: { x: number; y: number }[], fallback: GridGeometry): GridGeometry {
  if (!pts.length) return fallback;
  const left = Math.min(...pts.map((p) => p.x));
  const top = Math.min(...pts.map((p) => p.y));
  const xs = [...new Set(pts.map((p) => Math.round(p.x)))].sort((a, b) => a - b);
  const ys = [...new Set(pts.map((p) => Math.round(p.y)))].sort((a, b) => a - b);
  let colPitch = fallback.colPitch;
  for (let i = 1; i < xs.length; i++) colPitch = Math.min(colPitch, xs[i] - xs[i - 1]);
  let rowPitch = fallback.rowPitch;
  for (let i = 1; i < ys.length; i++) rowPitch = Math.min(rowPitch, ys[i] - ys[i - 1]);
  const firstRowY = Math.round(pts[0].y);
  const cols = Math.max(1, pts.filter((p) => Math.round(p.y) === firstRowY).length);
  return { left, top, colPitch, rowPitch, cols };
}

// insertion index in a wrap grid, pure arithmetic: the geometry never changes
// mid-drag, so the pointer maps straight to a cell — valid while the preview
// reorders live
function gridInsertionIndex(x: number, y: number, geo: GridGeometry, stationaryCount: number): number {
  const row = Math.max(0, Math.floor((y - geo.top) / geo.rowPitch + 0.5));
  const col = Math.max(0, Math.min(geo.cols, Math.floor((x - geo.left) / geo.colPitch + 0.5)));
  return Math.max(0, Math.min(stationaryCount, row * geo.cols + col));
}

async function measureFavItems(registry: WindowDragRegistry): Promise<FavoriteMeasurements> {
  const favs = Object.values(tabs())
    .filter((x) => x.kind === "favorite")
    .sort((a, b) => a.order - b.order);
  const ms = await measureRegisteredRefs(favs, registry.favRefs);
  const pts: { id: string; x: number; y: number }[] = [];
  favs.forEach((f, i) => {
    const m = ms[i];
    if (m && m.pagePosition && isFinite(m.pagePosition.x)) pts.push({ id: f.id, x: m.pagePosition.x, y: m.pagePosition.y });
  });
  return { ids: pts.map((p) => p.id), geo: deriveGridGeometry(pts, emptyGridGeometry()) };
}

// insertion index in the wrap grid, pure arithmetic: the grid origin, pitches
// and column count were captured at drag start and never change mid-drag, so
// the pointer maps straight to a cell — valid while the preview reorders live
function hitTestFavReorder(geometry: TabDragGeometry, x: number, y: number, tabId: string): { section: string; index: number } | null {
  if (!geometry.favoritesRect || !geometry.favoriteIds.length) return null;
  const r = geometry.favoritesRect;
  if (x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) return null;
  const isFav = tabs()[tabId]?.kind === "favorite";
  const stationaryCount = geometry.favoriteIds.filter((id) => id !== tabId).length;
  const index = gridInsertionIndex(x, y, geometry.favoriteGrid, stationaryCount);
  if (isFav) {
    // dropping back home changes nothing, so the preview stays out of it
    const rows = Object.values(tabs()).filter((x) => x.kind === "favorite").sort((a, b) => a.order - b.order);
    let home = 0;
    for (const row2 of rows) {
      if (row2.id === tabId) break;
      home++;
    }
    if (index === home) return null;
  }
  return { section: "favorite", index };
}

export interface TabDragHit {
  target: DragTargetInfo | null;
  reorder: { section: string; index: number } | null;
}

export function hitTestTabDrag(
  geometry: TabDragGeometry,
  x: number,
  y: number,
  tabId: string,
  currentLayout: DockAreaLayout | null = dragWindowSnapshot(geometry.windowId).layout,
): TabDragHit {
  const favReorder = hitTestFavReorder(geometry, x, y, tabId);
  const target = hitTestViewport(geometry, x, y, tabId, currentLayout) ?? (favReorder ? null : hitTestFavorites(geometry, x, y, tabId));
  const reorder = target ? null : favReorder ?? hitTestReorder(geometry, x, y, tabId);
  return { target, reorder };
}

export async function measureTabDragGeometry(windowId: WindowId, tabId: string): Promise<TabDragGeometry> {
  const registry = dragRegistryForWindow(windowId);
  const snapshot = dragWindowSnapshot(windowId);
  const [viewportRects, rowMeasurements, favoritesRect, favoriteMeasurements] = await Promise.all([
    measureViewports(snapshot.layout, registry),
    measureRows(tabId, snapshot.activeSpaceId, registry.rowRefs),
    measureFavorites(registry),
    measureFavItems(registry),
  ]);
  let minViewportX = Infinity;
  for (const r of viewportRects.values()) minViewportX = Math.min(minViewportX, r.x);
  return {
    windowId,
    viewportRects,
    rowMetrics: rowMeasurements.metrics,
    rowsSpan: rowMeasurements.span,
    minViewportX,
    favoritesRect,
    favoriteIds: favoriteMeasurements.ids,
    favoriteGrid: favoriteMeasurements.geo,
  };
}

// the drag engine: responder events drive every update — no polling, no pan
// values, no visual translation of the row itself. the row views never move
// with the pointer; the preview reordering and the floating overlay do all the
// visual work, which is why nothing can ghost or be left behind
interface DragPoint { x: number; y: number }

// React Native's responder events carry the touched finger; use the centroid
// when several fingers are down so the preview stays under the gesture
function eventPoint(e: GestureResponderEvent): DragPoint {
  const points = e.touches.length ? e.touches : [e];
  let x = 0;
  let y = 0;
  for (const p of points) {
    x += p.pageX;
    y += p.pageY;
  }
  return { x: x / points.length, y: y / points.length };
}

// measurement is async, so a quick release/terminate can happen before the
// drag state exists; each window's generation invalidates only its own start
const tabDragGenerations = new Map<WindowId, number>();
let dragGeometry: TabDragGeometry | null = null;

function nextDragGeneration(generations: Map<WindowId, number>, windowId: WindowId): number {
  const next = (generations.get(windowId) ?? 0) + 1;
  generations.set(windowId, next);
  return next;
}

function nextTabDragGeneration(windowId: WindowId): number {
  return nextDragGeneration(tabDragGenerations, windowId);
}

function clearOwnedTabDrag(windowId: WindowId) {
  if (dragGeometry?.windowId === windowId) dragGeometry = null;
  if (tabDrag()?.windowId === windowId) tabDrag.set(null);
}

async function startTabDrag(windowId: WindowId, tabId: string, point: DragPoint, selection?: DragSelection) {
  const selectedTabIds = new Set(selection?.() ?? []);
  const generation = nextTabDragGeneration(windowId);
  // measure read-only geometry in parallel, then commit it atomically: a
  // stale start invalidated while awaiting must not overwrite a newer drag
  const geometry = await measureTabDragGeometry(windowId, tabId);
  if (generation !== tabDragGenerations.get(windowId)) return;
  dragGeometry = geometry;
  const t = tabs()[tabId];
  tabDragPos.set(point);
  tabDrag.set({
    windowId,
    tabId,
    title: t ? t.title || t.url || "New tab" : "?",
    target: null,
    reorder: null,
    selectedTabIds,
  });
}

function updateTabDrag(windowId: WindowId, tabId: string, point: DragPoint) {
  const cur = tabDrag();
  const geometry = dragGeometry;
  const context = dragContext(cur, geometry, windowId);
  if (!context || context.drag.tabId !== tabId) return;
  const x = point.x;
  const y = point.y;
  tabDragPos.set({ x, y });
  const { target, reorder } = hitTestTabDrag(context.geometry, x, y, tabId);
  const sameTarget = (context.drag.target?.kind ?? null) === (target?.kind ?? null) && (context.drag.target?.groupId ?? null) === (target?.groupId ?? null);
  const sameReorder = (context.drag.reorder?.section ?? null) === (reorder?.section ?? null) && (context.drag.reorder?.index ?? null) === (reorder?.index ?? null);
  if (!sameTarget || !sameReorder) tabDrag.set({ ...context.drag, target, reorder });
}

function finishTabDrag(windowId: WindowId, tabId: string) {
  nextTabDragGeneration(windowId);
  const d = tabDrag();
  const geometry = dragGeometry;
  const context = dragContext(d, geometry, windowId);
  if (context?.drag.tabId === tabId) {
    const x = tabDragPos().x;
    const y = tabDragPos().y;
    const { target, reorder } = hitTestTabDrag(context.geometry, x, y, tabId);
    if (target) {
      if (target.kind === "favorite") { for (const id of currentDragMovers(tabId)) convertToFavorite(id); }
      else if (target.kind === "join") moveTabToGroup(tabId, windowId, target.groupId);
      else moveTabToSplit(tabId, windowId, target.groupId, target.kind);
    } else if (reorder) {
      if (reorder.section === "favorite") {
        const ids = [...currentDragMovers(tabId)];
        const normies = ids.filter((id) => tabs()[id]?.kind !== "favorite");
        for (const id of normies) convertToFavorite(id);
        reorderFavorites(ids, reorder.index);
      } else if (tabs()[tabId]?.kind === "favorite") {
        convertToNormal(tabId, reorder.index, windowId);
      } else {
        const movers = currentDragMovers(tabId);
        reorderRowsWithinSection(
          Object.values(tabs()).filter((x) => movers.has(x.id)).sort((a, b) => a.order - b.order).map((x) => x.id),
          reorder.index,
          windowId,
        );
      }
    }
  }
  clearOwnedTabDrag(windowId);
}

function cancelTabDrag(windowId: WindowId) {
  nextTabDragGeneration(windowId);
  clearOwnedTabDrag(windowId);
}

const DRAG_ACTIVATION_DISTANCE = 3;
const dragClaimed = (g: ResponderGestureState) => Math.abs(g.dx) > DRAG_ACTIVATION_DISTANCE || Math.abs(g.dy) > DRAG_ACTIVATION_DISTANCE;

// browser viewport handle (the toolbar strip). these props are stateless, so
// the toolbar can recreate them when it re-renders without carrying responder
// object state across renders; the strip feeds kumiko's tab drag engine
// instead of the hidden DockArea tab's native drag
export function viewportHandleDragHandlers(windowId: WindowId, tabId: string, selection?: DragSelection): TouchProps {
  return {
    onMoveShouldSetResponder: (_e, g) => dragClaimed(g),
    onResponderGrant: (e) => { void startTabDrag(windowId, tabId, eventPoint(e), selection); return true; },
    onResponderMove: (e) => { updateTabDrag(windowId, tabId, eventPoint(e)); },
    onResponderRelease: () => { finishTabDrag(windowId, tabId); },
    onResponderTerminate: () => { cancelTabDrag(windowId); },
  };
}

interface TrackedDragSource {
  windowId: WindowId;
  id: string;
}

// the row the finger started on. the container's panActivation claims
// natively before JS runs, so the grant would otherwise not know which row the
// gesture started on; rows report their touchstart here and clear it when a
// plain touch ends, while an active drag clears it on release/terminate
function dragSourceTouchHandlers(source: { current: TrackedDragSource | null }, windowId: WindowId, id: string): TouchProps {
  const untrack = () => {
    if (source.current?.windowId === windowId && source.current.id === id) source.current = null;
  };
  return {
    onTouchStart: () => { source.current = { windowId, id }; },
    onTouchEnd: untrack,
    onTouchCancel: untrack,
  };
}

interface DragLifecycle {
  start: (id: string, point: DragPoint, selection?: DragSelection) => void;
  currentId: () => string | null;
  update: (id: string, point: DragPoint) => void;
  finish: (id: string) => void;
  cancel: () => void;
}

// one responder for a whole list container: claims the gesture once the touch
// moves a few points (plain clicks never trigger it), then streams positions
// into the drag engine. the container never reparents mid-gesture, unlike the
// rows the preview reorders — this is what keeps drags alive
function containerDragHandlers(
  source: { current: TrackedDragSource | null },
  windowId: WindowId,
  lifecycle: DragLifecycle,
  selection?: DragSelection,
): TouchProps {
  const clearSource = () => {
    if (source.current?.windowId === windowId) source.current = null;
  };
  return {
    onMoveShouldSetResponder: (_e, g) => source.current?.windowId === windowId && dragClaimed(g),
    onResponderGrant: (e) => {
      const tracked = source.current;
      if (tracked?.windowId === windowId) lifecycle.start(tracked.id, eventPoint(e), selection);
      return true;
    },
    onResponderMove: (e) => {
      const id = lifecycle.currentId();
      if (id) lifecycle.update(id, eventPoint(e));
    },
    onResponderRelease: () => {
      const id = lifecycle.currentId();
      if (id) lifecycle.finish(id);
      else lifecycle.cancel();
      clearSource();
    },
    onResponderTerminate: () => {
      lifecycle.cancel();
      clearSource();
    },
  };
}

const rowDragSource: { current: TrackedDragSource | null } = { current: null };
export function rowDragTouchHandlers(windowId: WindowId, tabId: string): TouchProps {
  return dragSourceTouchHandlers(rowDragSource, windowId, tabId);
}

function tabDragLifecycle(windowId: WindowId): DragLifecycle {
  return {
    start: (id, p, selection) => void startTabDrag(windowId, id, p, selection),
    currentId: () => tabDragForWindow(windowId)?.tabId ?? null,
    update: (id, p) => updateTabDrag(windowId, id, p),
    finish: (id) => finishTabDrag(windowId, id),
    cancel: () => cancelTabDrag(windowId),
  };
}

export function rowDragHandlers(windowId: WindowId, selection?: DragSelection): TouchProps {
  return containerDragHandlers(rowDragSource, windowId, tabDragLifecycle(windowId), selection);
}

// rows in their would-be order while a drag hovers a reorder: the movers leave
// their spots and reinsert at the insertion index, so every row physically
// shifts around the gap — the placeholder is the rows themselves
export function previewOrder(rows: any[], section: string, windowId: WindowId): any[] {
  const d = tabDragForWindow(windowId);
  if (!d?.reorder || d.reorder.section !== section) return rows;
  const movers = dragMovers(d);
  const inside = [...movers].some((id) => rows.some((r) => r.id === id));
  const stationary = rows.filter((r) => !movers.has(r.id));
  const moving = rows.filter((r) => movers.has(r.id));
  const idx = Math.max(0, Math.min(stationary.length, d.reorder.index));
  if (!inside) {
    // outsiders pointing into this section: one phantom slot per mover
    // previews where they would land, pushing the stationary rows aside
    const phantoms = [...movers].map((id) => ({ id: `__phantom_${id}`, __phantom: true, sourceId: id }));
    return [...stationary.slice(0, idx), ...phantoms, ...stationary.slice(idx)];
  }
  return [...stationary.slice(0, idx), ...moving, ...stationary.slice(idx)];
}

// ---------------- space drags ----------------
// spaces reorder within their own grid row only — a small self-contained drag
// on the same shifting-placeholder model as the tab drags above: tiles never
// move with the pointer, the grid renders in its would-be order and the
// overlay carries the dragged tile
export interface SpaceDragState {
  windowId: WindowId;
  spaceId: string;
  index: number | null;
}
export const spaceDrag = signal<SpaceDragState | null>(null);
export const spaceDragPos = signal<{ x: number; y: number }>({ x: 0, y: 0 });

export function spaceDragForWindow(windowId: WindowId): SpaceDragState | null {
  return ownedByWindow(spaceDrag(), windowId);
}

export interface SpaceDragGeometry {
  windowId: WindowId;
  territory: DragRect | null;
  grid: GridGeometry;
}

const SPACE_TILE_PITCH = 52; // 44px tile + 8px gap, the measurement fallback
const SPACE_SLACK = 16; // the territory grows this much past the grid's edges
let spaceGeometry: SpaceDragGeometry | null = null;
// measurement is async; each window's generation invalidates only its own start
const spaceDragGenerations = new Map<WindowId, number>();

function nextSpaceDragGeneration(windowId: WindowId): number {
  return nextDragGeneration(spaceDragGenerations, windowId);
}

async function measureSpaceTiles(registry: WindowDragRegistry) {
  const ms = await measureRegisteredRefs(spaces(), registry.spaceRefs);
  const pts: { x: number; y: number }[] = [];
  for (const m of ms) {
    if (m && m.pagePosition && isFinite(m.pagePosition.x)) pts.push({ x: m.pagePosition.x, y: m.pagePosition.y });
  }
  return pts;
}

export async function measureSpaceDragGeometry(windowId: WindowId): Promise<SpaceDragGeometry> {
  const registry = dragRegistryForWindow(windowId);
  const [rect, pts] = await Promise.all([
    measureProbeRect(registry.spacesGridRootRef.current, registry.spacesGridProbeRef.current),
    measureSpaceTiles(registry),
  ]);
  return {
    windowId,
    territory: rect,
    grid: deriveGridGeometry(pts, { left: 0, top: 0, colPitch: SPACE_TILE_PITCH, rowPitch: SPACE_TILE_PITCH, cols: 1 }),
  };
}

export function hitTestSpaceReorder(geometry: SpaceDragGeometry, x: number, y: number, spaceId: string): number | null {
  if (!geometry.territory) return null;
  const r = geometry.territory;
  if (x < r.x - SPACE_SLACK || x >= r.x + r.w + SPACE_SLACK || y < r.y - SPACE_SLACK || y >= r.y + r.h + SPACE_SLACK) return null;
  const index = gridInsertionIndex(x, y, geometry.grid, spaces().length - 1);
  // dropping back home changes nothing, so the preview stays out of it
  let home = 0;
  for (const s of spaces()) {
    if (s.id === spaceId) break;
    home++;
  }
  return index === home ? null : index;
}

async function startSpaceDrag(windowId: WindowId, spaceId: string, point: DragPoint) {
  const generation = nextSpaceDragGeneration(windowId);
  const geometry = await measureSpaceDragGeometry(windowId);
  if (generation !== spaceDragGenerations.get(windowId)) return;
  spaceGeometry = geometry;
  spaceDragPos.set(point);
  spaceDrag.set({ windowId, spaceId, index: null });
}

function updateSpaceDrag(windowId: WindowId, spaceId: string, point: DragPoint) {
  const cur = spaceDrag();
  const geometry = spaceGeometry;
  const context = dragContext(cur, geometry, windowId);
  if (!context || context.drag.spaceId !== spaceId) return;
  spaceDragPos.set(point);
  const index = hitTestSpaceReorder(context.geometry, point.x, point.y, spaceId);
  if (index !== context.drag.index) spaceDrag.set({ ...context.drag, index });
}

function clearOwnedSpaceDrag(windowId: WindowId) {
  if (spaceGeometry?.windowId === windowId) spaceGeometry = null;
  if (spaceDrag()?.windowId === windowId) spaceDrag.set(null);
}

function finishSpaceDrag(windowId: WindowId, spaceId: string) {
  nextSpaceDragGeneration(windowId);
  const d = spaceDrag();
  const geometry = spaceGeometry;
  const context = dragContext(d, geometry, windowId);
  if (context?.drag.spaceId === spaceId) {
    const index = hitTestSpaceReorder(context.geometry, spaceDragPos().x, spaceDragPos().y, spaceId);
    if (index != null) reorderSpaces(spaceId, index);
  }
  clearOwnedSpaceDrag(windowId);
}

function cancelSpaceDrag(windowId: WindowId) {
  nextSpaceDragGeneration(windowId);
  clearOwnedSpaceDrag(windowId);
}

const spaceDragSource: { current: TrackedDragSource | null } = { current: null };
export function spaceDragTouchHandlers(windowId: WindowId, spaceId: string): TouchProps {
  return dragSourceTouchHandlers(spaceDragSource, windowId, spaceId);
}

function spaceDragLifecycle(windowId: WindowId): DragLifecycle {
  return {
    start: (id, p) => void startSpaceDrag(windowId, id, p),
    currentId: () => spaceDragForWindow(windowId)?.spaceId ?? null,
    update: (id, p) => updateSpaceDrag(windowId, id, p),
    finish: (id) => finishSpaceDrag(windowId, id),
    cancel: () => cancelSpaceDrag(windowId),
  };
}

export function spaceGridDragHandlers(windowId: WindowId): TouchProps {
  return containerDragHandlers(spaceDragSource, windowId, spaceDragLifecycle(windowId));
}

// spaces in their would-be order while a drag hovers a reorder, same model as
// the rows: the mover reinserts at the insertion index and every other tile
// physically shifts around the gap
export function previewOrderSpaces(list: Space[], windowId: WindowId): Space[] {
  const d = spaceDragForWindow(windowId);
  if (!d || d.index == null) return list;
  const mover = list.find((s) => s.id === d.spaceId);
  if (!mover) return list;
  const stationary = list.filter((s) => s.id !== d.spaceId);
  const idx = Math.max(0, Math.min(stationary.length, d.index));
  return [...stationary.slice(0, idx), mover, ...stationary.slice(idx)];
}

export function cleanupWindowDragState(windowId: WindowId) {
  windowDragRegistries.delete(windowId);
  dockDragPreviewCounts.delete(windowId);
  setDockDragActive(windowId, false);
  cancelTabDrag(windowId);
  cancelSpaceDrag(windowId);
  if (rowDragSource.current?.windowId === windowId) rowDragSource.current = null;
  if (spaceDragSource.current?.windowId === windowId) spaceDragSource.current = null;
  tabDragGenerations.delete(windowId);
  spaceDragGenerations.delete(windowId);
}
