// the drag & drop engine: responder-driven tab drags, viewport/favorites
// hit-testing, and the shifting-placeholder reorder model. rows never move with
// the pointer — the list renders in its would-be order and the overlay carries
// the dragged row, so nothing can ghost.
import { signal, type GestureResponderEvent, type ResponderGestureState, type TouchProps, type ViewRef } from "nsh";
import {
  tabs, spaces, activeSpaceId, layout, allGroupsInCenter, centerOf, findGroupOfPanel, panelKey, tabIdOf,
  moveTabToGroup, moveTabToSplit, convertToFavorite, convertToNormal, reorderRowsWithinSection, reorderFavorites, reorderSpaces,
} from "./store";
import type { Space } from "./store";

// viewport root refs by tab id (measured for drop hit-testing)
export const viewportRootRefs = new Map<string, ViewRef>();
// bottom-right probe refs by tab id: measure() positions are valid but sizes come out NaN,
// so a viewport's size is (probe position - root position)
export const viewportProbeRefs = new Map<string, ViewRef>();
// favorites panel root + probe: dropping a row on it favorites the tab
export const favoritesRootRef: { current: ViewRef | null } = { current: null };
export const favoritesProbeRef: { current: ViewRef | null } = { current: null };

export interface DragRect { x: number; y: number; w: number; h: number }
export interface DragTargetInfo {
  groupId: number;
  kind: "join" | "left" | "right" | "top" | "bottom" | "favorite";
  rect: DragRect; // the highlight rect, in page coordinates
}
export const tabDrag = signal<{
  tabId: string;
  title: string;
  target: DragTargetInfo | null;
  reorder: { section: string; index: number } | null;
  selectedTabIds: ReadonlySet<string>;
} | null>(null);
// the pointer position, hot path: only the floating overlay reads this, so
// rows never re-render for mere movement
export const tabDragPos = signal<{ x: number; y: number }>({ x: 0, y: 0 });

export type DragSelection = () => ReadonlySet<string>;

// rows register their refs so a drag can measure where every row sits
export const rowRefs = new Map<string, ViewRef>();
export const favRefs = new Map<string, ViewRef>();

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
interface RowMetric { id: string; top: number; mid: number }
interface RowMeasurements {
  metrics: RowMetric[];
  span: { top: number; bottom: number };
}
let dragRowMetrics: RowMetric[] = [];
let dragRowsSpan = { top: 0, bottom: 0 };
let dragMinViewportX = Infinity;

async function measureRegisteredRefs<T extends { id: string }>(entities: T[], refs: Map<string, ViewRef>) {
  return Promise.all(
    entities.map(async (entity) => {
      const ref = refs.get(entity.id);
      if (!ref) return null;
      try { return await ref.measure(); } catch { return null; }
    })
  );
}

async function measureRows(tabId: string): Promise<RowMeasurements> {
  const empty = { metrics: [], span: { top: 0, bottom: 0 } };
  const t = tabs()[tabId];
  if (!t) return empty;
  const kind = t.kind;
  const targetKind = kind === "favorite" ? "normal" : kind;
  const rows = Object.values(tabs())
    .filter((x) => x.kind === targetKind && x.spaceId === activeSpaceId())
    .sort((a, b) => a.order - b.order);
  const ms = await measureRegisteredRefs(rows, rowRefs);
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
function hitTestReorder(x: number, y: number, tabId: string): { section: string; index: number } | null {
  if (!dragRowMetrics.length) return null;
  if (isFinite(dragMinViewportX) && x >= dragMinViewportX - 2) return null;
  if (y < dragRowsSpan.top || y > dragRowsSpan.bottom) return null;
  const t = tabs()[tabId];
  if (!t) return null;
  const movers = currentDragMovers(tabId);
  const top0 = Math.min(...dragRowMetrics.map((r) => r.top));
  const pitch = dragRowMetrics.length > 1 ? dragRowMetrics[1].mid - dragRowMetrics[0].mid : 30;
  const stationaryCount = dragRowMetrics.filter((r) => !movers.has(r.id)).length;
  const index = Math.max(0, Math.min(stationaryCount, Math.floor((y - top0) / pitch + 0.5)));
  // dropping back home changes nothing, so the preview stays out of it:
  // home is where the stationary rows before the first mover already sit
  if (t.kind !== "favorite") {
    let home = 0;
    for (const r of dragRowMetrics) {
      if (movers.has(r.id)) break;
      home++;
    }
    if (index === home) return null;
    return { section: t.kind, index };
  }
  return { section: "normal", index };
}

let viewportRects = new Map<number, DragRect>();

async function measureViewports() {
  const out = new Map<number, DragRect>();
  const l = layout();
  if (!l) return out;
  for (const g of allGroupsInCenter(l)) {
    const keys = (g.panels ?? []) as string[];
    const active = keys[Math.min(g.activeIndex ?? 0, keys.length - 1)];
    const tid = active ? tabIdOf(active) : null;
    const ref = tid ? viewportRootRefs.get(tid) : null;
    if (!ref || !tid) continue;
    try {
      const probe = viewportProbeRefs.get(tid);
      if (!probe) continue;
      const [m, p] = await Promise.all([ref.measure(), probe.measure()]);
      if (m && p) {
        const w = p.pagePosition.x - m.pagePosition.x;
        const h = p.pagePosition.y - m.pagePosition.y;
        if (w > 4 && h > 4) {
          out.set(g.id, { x: m.pagePosition.x, y: m.pagePosition.y, w, h });
        }
      }
    } catch (err) {
      }
  }
  return out;
}

function hitTestViewport(x: number, y: number, tabId: string): DragTargetInfo | null {
  const key = panelKey(tabId);
  for (const [groupId, r] of viewportRects) {
    if (x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) continue;
    // dropping onto the tab's own group: meaningless when it is the only panel there
    const l = layout();
    if (l) {
      const grp = findGroupOfPanel(centerOf(l), key);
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

async function measureFavorites(): Promise<DragRect | null> {
  return measureProbeRect(favoritesRootRef.current, favoritesProbeRef.current);
}

let favoritesRect: DragRect | null = null;

function hitTestFavorites(x: number, y: number, tabId: string): DragTargetInfo | null {
  if (!favoritesRect) return null;
  const r = favoritesRect;
  if (x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) return null;
  if (tabs()[tabId]?.kind !== "normal") return null;
  return { groupId: -1, kind: "favorite", rect: { ...r } };
}

interface GridGeometry { left: number; top: number; colPitch: number; rowPitch: number; cols: number }
interface FavoriteMeasurements {
  ids: string[];
  geo: GridGeometry;
}
const emptyGridGeometry = (): GridGeometry => ({ left: 0, top: 0, colPitch: 40, rowPitch: 32, cols: 1 });
let favIds: string[] = [];
let favGeo = emptyGridGeometry();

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

async function measureFavItems(): Promise<FavoriteMeasurements> {
  const favs = Object.values(tabs())
    .filter((x) => x.kind === "favorite")
    .sort((a, b) => a.order - b.order);
  const ms = await measureRegisteredRefs(favs, favRefs);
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
function hitTestFavReorder(x: number, y: number, tabId: string): { section: string; index: number } | null {
  if (!favoritesRect || !favIds.length) return null;
  const r = favoritesRect;
  if (x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) return null;
  const isFav = tabs()[tabId]?.kind === "favorite";
  const stationaryCount = favIds.filter((id) => id !== tabId).length;
  const index = gridInsertionIndex(x, y, favGeo, stationaryCount);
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
// drag state exists; the generation invalidates that pending start
let dragGeneration = 0;

async function startTabDrag(tabId: string, point: DragPoint, selection?: DragSelection) {
  const selectedTabIds = new Set(selection?.() ?? []);
  const generation = ++dragGeneration;
  // measure read-only geometry in parallel, then commit it atomically: a
  // stale start invalidated while awaiting must not overwrite a newer drag
  const [nextViewportRects, rowMeasurements, nextFavoritesRect, favoriteMeasurements] = await Promise.all([
    measureViewports(),
    measureRows(tabId),
    measureFavorites(),
    measureFavItems(),
  ]);
  if (generation !== dragGeneration) return;
  viewportRects = nextViewportRects;
  dragMinViewportX = Infinity;
  for (const r of viewportRects.values()) dragMinViewportX = Math.min(dragMinViewportX, r.x);
  dragRowMetrics = rowMeasurements.metrics;
  dragRowsSpan = rowMeasurements.span;
  favoritesRect = nextFavoritesRect;
  favIds = favoriteMeasurements.ids;
  favGeo = favoriteMeasurements.geo;
  const t = tabs()[tabId];
  tabDragPos.set(point);
  tabDrag.set({
    tabId,
    title: t ? t.title || t.url || "New tab" : "?",
    target: null,
    reorder: null,
    selectedTabIds,
  });
}

function updateTabDrag(tabId: string, point: DragPoint) {
  const cur = tabDrag();
  if (!cur || cur.tabId !== tabId) return;
  const x = point.x;
  const y = point.y;
  tabDragPos.set({ x, y });
  const favReorder = hitTestFavReorder(x, y, tabId);
  const target = hitTestViewport(x, y, tabId) ?? (favReorder ? null : hitTestFavorites(x, y, tabId));
  const reorder = target ? null : favReorder ?? hitTestReorder(x, y, tabId);
  const sameTarget = (cur.target?.kind ?? null) === (target?.kind ?? null) && (cur.target?.groupId ?? null) === (target?.groupId ?? null);
  const sameReorder = (cur.reorder?.section ?? null) === (reorder?.section ?? null) && (cur.reorder?.index ?? null) === (reorder?.index ?? null);
  if (!sameTarget || !sameReorder) tabDrag.set({ ...cur, target, reorder });
}

function finishTabDrag(tabId: string) {
  dragGeneration++;
  const d = tabDrag();
  if (d?.tabId === tabId) {
    const x = tabDragPos().x;
    const y = tabDragPos().y;
    const favReorder = hitTestFavReorder(x, y, tabId);
    const target = hitTestViewport(x, y, tabId) ?? (favReorder ? null : hitTestFavorites(x, y, tabId));
    if (target) {
      if (target.kind === "favorite") { for (const id of currentDragMovers(tabId)) convertToFavorite(id); }
      else if (target.kind === "join") moveTabToGroup(tabId, "main", target.groupId);
      else moveTabToSplit(tabId, "main", target.groupId, target.kind);
    } else {
      const reorder = favReorder ?? hitTestReorder(x, y, tabId);
      if (reorder) {
        if (reorder.section === "favorite") {
          const ids = [...currentDragMovers(tabId)];
          const normies = ids.filter((id) => tabs()[id]?.kind !== "favorite");
          for (const id of normies) convertToFavorite(id);
          reorderFavorites(ids, reorder.index);
        } else if (tabs()[tabId]?.kind === "favorite") {
          convertToNormal(tabId, reorder.index, "main");
        } else {
          const movers = currentDragMovers(tabId);
          reorderRowsWithinSection(
            Object.values(tabs()).filter((x) => movers.has(x.id)).sort((a, b) => a.order - b.order).map((x) => x.id),
            reorder.index,
            "main",
          );
        }
      }
    }
  }
  tabDrag.set(null);
}

function cancelTabDrag() {
  dragGeneration++;
  tabDrag.set(null);
}

const DRAG_ACTIVATION_DISTANCE = 3;
const dragClaimed = (g: ResponderGestureState) => Math.abs(g.dx) > DRAG_ACTIVATION_DISTANCE || Math.abs(g.dy) > DRAG_ACTIVATION_DISTANCE;

// browser viewport handle (the toolbar strip). these props are stateless, so
// the toolbar can recreate them when it re-renders without carrying responder
// object state across renders; the strip feeds kumiko's tab drag engine
// instead of the hidden DockArea tab's native drag
export function viewportHandleDragHandlers(tabId: string, selection?: DragSelection): TouchProps {
  return {
    onMoveShouldSetResponder: (_e, g) => dragClaimed(g),
    onResponderGrant: (e) => { void startTabDrag(tabId, eventPoint(e), selection); return true; },
    onResponderMove: (e) => { updateTabDrag(tabId, eventPoint(e)); },
    onResponderRelease: () => { finishTabDrag(tabId); },
    onResponderTerminate: () => { cancelTabDrag(); },
  };
}

// the row the finger started on. the container's panActivation claims
// natively before JS runs, so the grant would otherwise not know which row the
// gesture started on; rows report their touchstart here and clear it when a
// plain touch ends, while an active drag clears it on release/terminate
function dragSourceTouchHandlers(source: { current: string | null }, id: string): TouchProps {
  const untrack = () => {
    if (source.current === id) source.current = null;
  };
  return {
    onTouchStart: () => { source.current = id; },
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
function containerDragHandlers(source: { current: string | null }, lifecycle: DragLifecycle, selection?: DragSelection): TouchProps {
  return {
    onMoveShouldSetResponder: (_e, g) => source.current != null && dragClaimed(g),
    onResponderGrant: (e) => {
      if (source.current) lifecycle.start(source.current, eventPoint(e), selection);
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
      source.current = null;
    },
    onResponderTerminate: () => {
      lifecycle.cancel();
      source.current = null;
    },
  };
}

const rowDragSource: { current: string | null } = { current: null };
export function rowDragTouchHandlers(tabId: string): TouchProps {
  return dragSourceTouchHandlers(rowDragSource, tabId);
}

// a drag engine's lifecycle as data, built once at module scope: the engines
// share the responder shape through containerDragHandlers
const tabDragLifecycle: DragLifecycle = { start: (id, p, selection) => void startTabDrag(id, p, selection), currentId: () => tabDrag()?.tabId ?? null, update: updateTabDrag, finish: finishTabDrag, cancel: cancelTabDrag };

export function rowDragHandlers(selection?: DragSelection): TouchProps {
  return containerDragHandlers(rowDragSource, tabDragLifecycle, selection);
}

// rows in their would-be order while a drag hovers a reorder: the movers leave
// their spots and reinsert at the insertion index, so every row physically
// shifts around the gap — the placeholder is the rows themselves
export function previewOrder(rows: any[], section: string): any[] {
  const d = tabDrag();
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
export const spaceDrag = signal<{ spaceId: string; index: number | null } | null>(null);
export const spaceDragPos = signal<{ x: number; y: number }>({ x: 0, y: 0 });
// tiles register their refs so a drag can measure where every tile sits
export const spaceRefs = new Map<string, ViewRef>();
// spaces grid root + probe: the drag territory, measured like the favorites panel
export const spacesGridRootRef: { current: ViewRef | null } = { current: null };
export const spacesGridProbeRef: { current: ViewRef | null } = { current: null };

const SPACE_TILE_PITCH = 52; // 44px tile + 8px gap, the measurement fallback
const SPACE_SLACK = 16; // the territory grows this much past the grid's edges
let spaceGeo = emptyGridGeometry();
let spaceTerritory: DragRect | null = null;
// measurement is async; the generation invalidates a pending start, as in the tab drag
let spaceDragGeneration = 0;

async function measureSpaceTiles() {
  const ms = await measureRegisteredRefs(spaces(), spaceRefs);
  const pts: { x: number; y: number }[] = [];
  for (const m of ms) {
    if (m && m.pagePosition && isFinite(m.pagePosition.x)) pts.push({ x: m.pagePosition.x, y: m.pagePosition.y });
  }
  return pts;
}

function hitTestSpaceReorder(x: number, y: number, spaceId: string): number | null {
  if (!spaceTerritory) return null;
  const r = spaceTerritory;
  if (x < r.x - SPACE_SLACK || x >= r.x + r.w + SPACE_SLACK || y < r.y - SPACE_SLACK || y >= r.y + r.h + SPACE_SLACK) return null;
  const index = gridInsertionIndex(x, y, spaceGeo, spaces().length - 1);
  // dropping back home changes nothing, so the preview stays out of it
  let home = 0;
  for (const s of spaces()) {
    if (s.id === spaceId) break;
    home++;
  }
  return index === home ? null : index;
}

async function startSpaceDrag(spaceId: string, point: DragPoint) {
  const generation = ++spaceDragGeneration;
  const [rect, pts] = await Promise.all([
    measureProbeRect(spacesGridRootRef.current, spacesGridProbeRef.current),
    measureSpaceTiles(),
  ]);
  if (generation !== spaceDragGeneration) return;
  spaceTerritory = rect;
  spaceGeo = deriveGridGeometry(pts, { left: 0, top: 0, colPitch: SPACE_TILE_PITCH, rowPitch: SPACE_TILE_PITCH, cols: 1 });
  spaceDragPos.set(point);
  spaceDrag.set({ spaceId, index: null });
}

function updateSpaceDrag(spaceId: string, point: DragPoint) {
  const cur = spaceDrag();
  if (!cur || cur.spaceId !== spaceId) return;
  spaceDragPos.set(point);
  const index = hitTestSpaceReorder(point.x, point.y, spaceId);
  if (index !== cur.index) spaceDrag.set({ ...cur, index });
}

function finishSpaceDrag(spaceId: string) {
  spaceDragGeneration++;
  const d = spaceDrag();
  if (d?.spaceId === spaceId) {
    const index = hitTestSpaceReorder(spaceDragPos().x, spaceDragPos().y, spaceId);
    if (index != null) reorderSpaces(spaceId, index);
  }
  spaceDrag.set(null);
}

function cancelSpaceDrag() {
  spaceDragGeneration++;
  spaceDrag.set(null);
}

const spaceDragSource: { current: string | null } = { current: null };
export function spaceDragTouchHandlers(spaceId: string): TouchProps {
  return dragSourceTouchHandlers(spaceDragSource, spaceId);
}

const spaceDragLifecycle: DragLifecycle = { start: (id, p) => void startSpaceDrag(id, p), currentId: () => spaceDrag()?.spaceId ?? null, update: updateSpaceDrag, finish: finishSpaceDrag, cancel: cancelSpaceDrag };

export function spaceGridDragHandlers(): TouchProps {
  return containerDragHandlers(spaceDragSource, spaceDragLifecycle);
}

// spaces in their would-be order while a drag hovers a reorder, same model as
// the rows: the mover reinserts at the insertion index and every other tile
// physically shifts around the gap
export function previewOrderSpaces(list: Space[]): Space[] {
  const d = spaceDrag();
  if (!d || d.index == null) return list;
  const mover = list.find((s) => s.id === d.spaceId);
  if (!mover) return list;
  const stationary = list.filter((s) => s.id !== d.spaceId);
  const idx = Math.max(0, Math.min(stationary.length, d.index));
  return [...stationary.slice(0, idx), mover, ...stationary.slice(idx)];
}
