// kumiko panels: viewport (webview+address bar), vertical tabs, favorites, extensions.
import { signal, effect, View, Text, Scroll, WebView, Image, Clipboard, createAnimatedValue, keymap, type WebViewRef, type WebViewNavigation } from "nsh";
import { Menu } from "nsh/desktop";
import { Button, Input, Command } from "nsh/base";
import {
  tabs, spaces, activeSpaceId, focusedGroupId, panelKey, tabIdOf, updateTab,
  activateTab, closeTab, sleepTab, createTab, switchSpace, createSpace, convertToFavorite,
  splitViewportWithNewTab, moveTabToGroup, moveTabToSplit, targetGroupId, unsplitGroup, reorderRowsWithinSection,
  layout, allGroupsInCenter, centerOf, findGroupOfPanel, reorderFavorites, convertToNormal, createTabsBelow, urlsOfClipboardText,
} from "./store";

// live webview refs by tab id
export const webviews = new Map<string, WebViewRef>();
// address bar input refs by tab id
export const addrRefs = new Map<string, any>();

// find-in-page state: which tab's bar is open + query
export const findBar = signal<{ tabId: string | null; open: boolean }>({ tabId: null, open: false });
// each viewport registers its finder so shortcuts can drive it from outside
export const findSteppers = new Map<string, (dir: 1 | -1) => void>();
let unbindFindKeys: (() => void) | null = null;
let findScanTimer: any = null;

// ---------------- vertical-list drag & drop onto viewports ----------------

// viewport root refs by tab id (measured for drop hit-testing)
const viewportRootRefs = new Map<string, any>();
// bottom-right probe refs by tab id: measure() positions are valid but sizes come out NaN,
// so a viewport's size is (probe position - root position)
const viewportProbeRefs = new Map<string, any>();
// favorites panel root + probe: dropping a row on it favorites the tab
const favoritesRootRef: { current: any } = { current: null };
const favoritesProbeRef: { current: any } = { current: null };
export const favoritesIslandRoot = favoritesRootRef;
export const favoritesIslandProbe = favoritesProbeRef;

export interface DragRect { x: number; y: number; w: number; h: number }
export interface DragTargetInfo {
  groupId: number;
  kind: "join" | "left" | "right" | "top" | "bottom" | "favorite";
  rect: DragRect; // the highlight rect, in page coordinates
}
export const listDrag = signal<{
  tabId: string;
  title: string;
  ox: number;
  oy: number;
  x: number;
  y: number;
  target: DragTargetInfo | null;
  reorder: { section: string; index: number } | null;
} | null>(null);

// rows register their refs so a drag can measure where every row sits
const rowRefs = new Map<string, any>();
const favRefs = new Map<string, any>();

// the rows a drag would move: the dragged row's whole selection when it is
// selected, constrained to its own section, else the row alone
function dragMovers(d: { tabId: string }): Set<string> {
  const t = tabs()[d.tabId];
  if (!t) return new Set([d.tabId]);
  const sel = selectedTabIds();
  if (sel.has(d.tabId) && sel.size > 1) {
    const out = new Set<string>();
    for (const x of Object.values(tabs())) {
      if (sel.has(x.id) && x.kind === t.kind && x.spaceId === t.spaceId) out.add(x.id);
    }
    return out;
  }
  return new Set([d.tabId]);
}

// measured row positions of the dragged row's section, captured at drag start
let dragRowMetrics: { id: string; top: number; mid: number }[] = [];
let dragRowsSpan = { top: 0, bottom: 0 };
let dragMinViewportX = Infinity;

async function measureRows(tabId: string) {
  const t = tabs()[tabId];
  if (!t) return;
  const kind = t.kind;
  const targetKind = kind === "favorite" ? "normal" : kind;
  const rows = Object.values(tabs())
    .filter((x) => x.kind === targetKind && x.spaceId === activeSpaceId())
    .sort((a, b) => a.order - b.order);
  const ms = await Promise.all(
    rows.map((r) => {
      const ref = rowRefs.get(r.id);
      if (!ref) return Promise.resolve(null);
      try { return ref.measure(); } catch { return Promise.resolve(null); }
    })
  );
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
  dragRowMetrics = tops.map((r) => ({ ...r, mid: r.top + pitch / 2 }));
  dragRowsSpan = {
    top: tops.length ? tops[0].top - 8 : 0,
    bottom: tops.length ? tops[tops.length - 1].top + pitch + 8 : 0,
  };
}

// insertion index over the stationary rows of the section, or null when the
// pointer is outside the list's territory
function hitTestReorder(x: number, y: number, tabId: string): { section: string; index: number } | null {
  if (!dragRowMetrics.length) return null;
  if (isFinite(dragMinViewportX) && x >= dragMinViewportX - 2) return null;
  if (y < dragRowsSpan.top || y > dragRowsSpan.bottom) return null;
  const t = tabs()[tabId];
  if (!t) return null;
  const movers = dragMovers({ tabId });
  const stationary = dragRowMetrics.filter((r) => !movers.has(r.id));
  let index = 0;
  for (const r of stationary) if (y > r.mid) index++;
  // dropping back home changes nothing, so the line stays hidden there:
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

// derived animated nodes of the drag in progress (raw pan value minus its baseline at drag
// start: pan values keep their final translation after a drop, so binding them directly drifts
// the preview further with every drag), bound to the overlay preview's transform
export const dragPanValues: { x: any; y: any } = { x: null, y: null };
let dragBase = { x: 0, y: 0 };

let viewportRects = new Map<number, DragRect>();
let dragTimer: any = null;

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

async function measureFavorites(): Promise<DragRect | null> {
  const root = favoritesRootRef.current;
  const probe = favoritesProbeRef.current;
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

let favoritesRect: DragRect | null = null;

function hitTestFavorites(x: number, y: number, tabId: string): DragTargetInfo | null {
  if (!favoritesRect) return null;
  const r = favoritesRect;
  if (x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) return null;
  if (tabs()[tabId]?.kind !== "normal") return null;
  return { groupId: -1, kind: "favorite", rect: { ...r } };
}

let favMetrics: { id: string; x: number; y: number; midX: number; midY: number }[] = [];

async function measureFavItems() {
  const favs = Object.values(tabs())
    .filter((x) => x.kind === "favorite")
    .sort((a, b) => a.order - b.order);
  const ms = await Promise.all(
    favs.map((f) => {
      const ref = favRefs.get(f.id);
      if (!ref) return Promise.resolve(null);
      try { return ref.measure(); } catch { return Promise.resolve(null); }
    })
  );
  const pts: { id: string; x: number; y: number }[] = [];
  favs.forEach((f, i) => {
    const m = ms[i];
    if (m && m.pagePosition && isFinite(m.pagePosition.x)) pts.push({ id: f.id, x: m.pagePosition.x, y: m.pagePosition.y });
  });
  favMetrics = pts.map((p) => ({ ...p, midX: p.x + 18, midY: p.y + 14 }));
}

// insertion index in the wrap grid: items in rows above the pointer, plus
// same-row items left of it, count as before (the dragged item excluded)
function hitTestFavReorder(x: number, y: number, tabId: string): { section: string; index: number } | null {
  if (!favoritesRect || !favMetrics.length) return null;
  const r = favoritesRect;
  if (x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) return null;
  if (tabs()[tabId]?.kind !== "favorite") return null;
  // row pitch from the measured centers: distinct center lines sorted, the
  // smallest gap between them. a fixed band misclassified cursors near an
  // item's top/bottom edge and threw the line to a row boundary far away
  const ys = [...new Set(favMetrics.filter((m) => m.id !== tabId).map((m) => Math.round(m.midY)))].sort((a, b) => a - b);
  let pitch = 32;
  for (let i = 1; i < ys.length; i++) pitch = Math.min(pitch, ys[i] - ys[i - 1]);
  const rowHalf = Math.max(12, pitch / 2);
  let index = 0;
  for (const m of favMetrics) {
    if (m.id === tabId) continue;
    const dy = m.midY - y;
    if (dy < -rowHalf) index++;
    else if (Math.abs(dy) <= rowHalf && m.midX < x) index++;
  }
  // dropping back home changes nothing, so no line there: home is the count of
  // items before the dragged one's current position (itself excluded)
  const rows = Object.values(tabs()).filter((x) => x.kind === "favorite").sort((a, b) => a.order - b.order);
  let home = 0;
  for (const row of rows) {
    if (row.id === tabId) break;
    home++;
  }
  if (index === home) return null;
  return { section: "favorite", index };
}

function stopDragPolling() {
  if (dragTimer) {
    clearInterval(dragTimer);
    dragTimer = null;
  }
}

async function startListDrag(tabId: string, e: any, px: any, py: any) {
  let bx = 0;
  let by = 0;
  try {
    [bx, by] = await Promise.all([px.getValue(), py.getValue()]);
  } catch {}
  dragBase = { x: bx, y: by };
  dragPanValues.x = px.sub(bx);
  dragPanValues.y = py.sub(by);
  viewportRects = await measureViewports();
  dragMinViewportX = Infinity;
  for (const r of viewportRects.values()) dragMinViewportX = Math.min(dragMinViewportX, r.x);
  await measureRows(tabId);
  favoritesRect = await measureFavorites();
  await measureFavItems();
  const t = tabs()[tabId];
  listDrag.set({
    tabId,
    title: t ? t.title || t.url || "New tab" : "?",
    ox: e.origin.x,
    oy: e.origin.y,
    x: e.origin.x,
    y: e.origin.y,
    target: null,
    reorder: null,
  });
  stopDragPolling();
  dragTimer = setInterval(async () => {
    const d = listDrag();
    if (!d) {
      stopDragPolling();
      return;
    }
    let vx = 0;
    let vy = 0;
    try {
      vx = ((await px.getValue()) ?? 0) - dragBase.x;
      vy = ((await py.getValue()) ?? 0) - dragBase.y;
    } catch {}
    const x = d.ox + vx;
    const y = d.oy + vy;
    const target = hitTestViewport(x, y, tabId) ?? hitTestFavorites(x, y, tabId);
    const reorder = target ? null : hitTestFavReorder(x, y, tabId) ?? hitTestReorder(x, y, tabId);
    const cur = listDrag();
    if (cur) listDrag.set({ ...cur, x, y, target, reorder });
  }, 33);
}

function endListDrag(tabId: string, e: any) {
  stopDragPolling();
  const d = listDrag();
  if (d) {
    const x = e.origin.x + e.translation.x;
    const y = e.origin.y + e.translation.y;
    const target = hitTestViewport(x, y, tabId) ?? hitTestFavorites(x, y, tabId);
    if (target && !e.cancelled) {
      if (target.kind === "favorite") convertToFavorite(tabId);
      else if (target.kind === "join") moveTabToGroup(tabId, target.groupId);
      else moveTabToSplit(tabId, target.groupId, target.kind);
    } else if (!e.cancelled) {
      const reorder = hitTestFavReorder(x, y, tabId) ?? hitTestReorder(x, y, tabId);
      if (reorder) {
        if (reorder.section === "favorite") {
          reorderFavorites([tabId], reorder.index);
        } else if (tabs()[tabId]?.kind === "favorite") {
          convertToNormal(tabId, reorder.index);
        } else {
          const movers = dragMovers({ tabId });
          reorderRowsWithinSection(
            Object.values(tabs()).filter((x) => movers.has(x.id)).sort((a, b) => a.order - b.order).map((x) => x.id),
            reorder.index
          );
        }
      }
    }
  }
  listDrag.set(null);
  dragPanValues.x = null;
  dragPanValues.y = null;
}

// multi-select in vertical tabs
const selectedTabIds = signal<Set<string>>(new Set());
// range-selection anchor: the row last plain-clicked, as macOS lists keep it
const selectionAnchor = signal<string | null>(null);

// every row of the active space in display order (pinned first, then normal)
function rowOrder(): string[] {
  const mine = (kind: string) =>
    Object.values(tabs())
      .filter((t) => t.kind === kind && t.spaceId === activeSpaceId())
      .sort((a, b) => a.order - b.order)
      .map((t) => t.id);
  return [...mine("pinned"), ...mine("normal")];
}

// select the inclusive range between the anchor and `id`; falls back to the row alone without an anchor
function selectRangeTo(id: string) {
  const rows = rowOrder();
  const anchor = selectionAnchor();
  const ai = anchor ? rows.indexOf(anchor) : -1;
  const bi = rows.indexOf(id);
  if (ai < 0 || bi < 0) {
    selectedTabIds.set(new Set([id]));
    return;
  }
  const [lo, hi] = ai <= bi ? [ai, bi] : [bi, ai];
  selectedTabIds.set(new Set(rows.slice(lo, hi + 1)));
}

function displayUrl(url: string): string {
  return url.startsWith("about:") ? "" : url;
}

function normalizeUrl(input: string): string {
  const s = input.trim();
  if (!s) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return s;
  if (/^[^\s]+\.[^\s]{2,}$/.test(s)) return `https://${s}`;
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

// in-page find engine: scans text nodes into Ranges and paints them through the
// Custom Highlight API, so nothing in the page's DOM changes. reports exact
// count and position over the bridge after every operation.
const FIND_BOOTSTRAP = `
(function(){
  if (!window.__kumikoFind) {
    var ranges = [], idx = 0, rectCache = [], cacheSx = 0, cacheSy = 0, scanGen = 0, badgeNodes = [], prevIdx = -1;
    function ensureStyle() {
      if (document.getElementById('kumiko-find-style')) return;
      var st = document.createElement('style');
      st.id = 'kumiko-find-style';
      st.textContent = '::highlight(kumiko-find){background-color:rgba(255,213,0,0.45);color:inherit;}' +
        '::highlight(kumiko-find-current){background-color:rgba(255,130,0,0.9);color:#111;}';
      (document.head || document.documentElement).appendChild(st);
    }
    function showMask() {
      clearMask();
      if (!ranges.length) return;
      // an SVG mask (white sheet, black holes) is the only cross-WebKit way:
      // clip-path:path() ignores the separate clip-rule property and would
      // fill the holes back in
      var dw = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0);
      var dh = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
      var sx = cacheSx, sy = cacheSy;
      var NS = 'http://www.w3.org/2000/svg';
      var svg = document.createElementNS(NS, 'svg');
      svg.id = 'kumiko-find-mask';
      svg.setAttribute('width', String(dw));
      svg.setAttribute('height', String(dh));
      svg.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;z-index:2147483646;';
      var defs = document.createElementNS(NS, 'defs');
      var mask = document.createElementNS(NS, 'mask');
      mask.setAttribute('id', 'kumiko-find-holes');
      var full = document.createElementNS(NS, 'rect');
      full.setAttribute('x', '0'); full.setAttribute('y', '0');
      full.setAttribute('width', String(dw)); full.setAttribute('height', String(dh));
      full.setAttribute('fill', '#fff');
      mask.appendChild(full);
      var holes = 0;
      for (var i = 0; i < rectCache.length && holes < 200; i++) {
        var rects = rectCache[i];
        for (var j = 0; j < rects.length && holes < 200; j++) {
          var rc = rects[j];
          if (rc.width < 1 || rc.height < 1) continue;
          var h = document.createElementNS(NS, 'rect');
          h.setAttribute('x', String(rc.left + sx - 2));
          h.setAttribute('y', String(rc.top + sy - 2));
          h.setAttribute('width', String(rc.width + 4));
          h.setAttribute('height', String(rc.height + 4));
          h.setAttribute('rx', '3');
          h.setAttribute('fill', '#000');
          mask.appendChild(h);
          holes++;
        }
      }
      defs.appendChild(mask);
      svg.appendChild(defs);
      var dim = document.createElementNS(NS, 'rect');
      dim.setAttribute('x', '0'); dim.setAttribute('y', '0');
      dim.setAttribute('width', String(dw)); dim.setAttribute('height', String(dh));
      dim.setAttribute('fill', 'rgba(0,0,0,0.45)');
      dim.setAttribute('mask', 'url(#kumiko-find-holes)');
      svg.appendChild(dim);
      // ordinal badges over the holes, painted after the dim so they sit on
      // top: the current match is orange, the rest a quiet dark grey. the
      // rects come from the scan-time cache: re-reading them here forced a
      // layout pass per badge on every step. nodes are kept by index so
      // stepping can recolor two badges instead of rebuilding the layer
      badgeNodes = [];
      for (var bi = 0; bi < rectCache.length && bi < 200; bi++) {
        var br = rectCache[bi];
        if (!br.length || br[0].width < 1) { badgeNodes[bi] = null; continue; }
        var cur = bi === idx;
        var label = String(bi + 1);
        var bw = 9 + label.length * 5.5, bh = 12;
        var bx = br[0].left + sx - 2, by = br[0].top + sy - bh - 1;
        if (by < 0) by = br[0].top + sy + br[0].height + 3;
        var badge = document.createElementNS(NS, 'rect');
        badge.setAttribute('x', String(bx)); badge.setAttribute('y', String(by));
        badge.setAttribute('width', String(bw)); badge.setAttribute('height', String(bh));
        badge.setAttribute('rx', '3');
        badge.setAttribute('fill', cur ? '#ff8200' : 'rgba(50,50,50,0.85)');
        badgeNodes[bi] = badge;
        svg.appendChild(badge);
        var bt = document.createElementNS(NS, 'text');
        bt.setAttribute('x', String(bx + bw / 2)); bt.setAttribute('y', String(by + bh - 3));
        bt.setAttribute('text-anchor', 'middle');
        bt.setAttribute('font-size', '9');
        bt.setAttribute('font-family', '-apple-system, system-ui, sans-serif');
        bt.setAttribute('fill', '#fff');
        bt.textContent = label;
        svg.appendChild(bt);
      }
      (document.documentElement || document.body).appendChild(svg);
    }
    function clearMask() {
      var old = document.getElementById('kumiko-find-mask');
      if (old) old.remove();
    }
    function paint() {
      // mask-only mode: the holes reveal the matches, no text highlight
      try {
        if (window.CSS && CSS.highlights) {
          CSS.highlights.delete('kumiko-find');
          CSS.highlights.delete('kumiko-find-current');
        }
      } catch (e) {}
    }
    function report() {
      try { window.nsh.postMessage(JSON.stringify({ type: 'findcount', count: ranges.length, pos: ranges.length ? idx + 1 : 0 })); } catch (e) {}
    }
    function setCurrent(i) {
      var prev = prevIdx;
      idx = i;
      prevIdx = i;
      paint();
      // the svg stays put in document coordinates, so stepping only recolors
      // the two badges that changed; rebuilding it per step was the slow part
      if (badgeNodes[prev]) badgeNodes[prev].setAttribute('fill', 'rgba(50,50,50,0.85)');
      if (badgeNodes[idx]) badgeNodes[idx].setAttribute('fill', '#ff8200');
      var r = ranges[idx];
      if (r) {
        var el = r.startContainer && r.startContainer.parentElement;
        if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', behavior: 'instant' in window ? 'instant' : 'auto' });
      }
    }
    window.__kumikoFind = {
      run: function(query) {
        this.clear();
        var gen = ++scanGen;
        if (!query || !document.body) { report(); return; }
        ensureStyle();
        var q = query.toLowerCase();
        // only count what the page actually renders: anything under a
        // display:none or visibility:hidden ancestor is invisible. computed
        // styles are cached per element since siblings share their ancestors
        var visCache = new Map();
        function visible(el) {
          while (el && el !== document.body) {
            var v = visCache.get(el);
            if (v === undefined) {
              var cs = getComputedStyle(el);
              // screen-reader-only text is not display:none but clips to zero:
              // it must not count, or the first hits point nowhere visible
              var clipped = (cs.clip && cs.clip.indexOf('rect(0') === 0) ||
                (cs.clipPath && cs.clipPath.indexOf('inset(50%') === 0) ||
                (cs.clipPath && cs.clipPath.indexOf('inset(100%') === 0) ||
                cs.fontSize === '0px';
              v = (cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse' && !clipped) ? 1 : 0;
              visCache.set(el, v);
            }
            if (!v) return false;
            el = el.parentElement;
          }
          return true;
        }
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
          acceptNode: function(n) {
            if (!n.nodeValue || n.nodeValue.toLowerCase().indexOf(q) < 0) return NodeFilter.FILTER_REJECT;
            var p = n.parentElement;
            if (!p) return NodeFilter.FILTER_REJECT;
            var tag = p.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'IFRAME') return NodeFilter.FILTER_REJECT;
            if (!visible(p)) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
          }
        });
        // finishing freezes the geometry of at most 200 matches: reading a
        // thousand live client rects forced a layout pass nearly per rect,
        // which was most of the cost on match-heavy pages
        var node = null;
        function finish() {
          rectCache = [];
          cacheSx = window.scrollX || 0; cacheSy = window.scrollY || 0;
          for (var ci = 0; ci < ranges.length && ci < 200; ci++) {
            var crs = ranges[ci].getClientRects(), arr = [];
            for (var cj = 0; cj < crs.length; cj++) arr.push(crs[cj]);
            rectCache.push(arr);
          }
          if (ranges.length) { showMask(); setCurrent(0); } else { paint(); clearMask(); }
          report();
        }
        // the scan runs in 8ms slices so the page never freezes mid-typing;
        // the count reports as it grows, and a new query cancels stale slices
        function chunk() {
          if (gen !== scanGen) return;
          var t0 = Date.now();
          while (Date.now() - t0 < 8) {
            if (!node) node = walker.nextNode();
            if (!node) { finish(); return; }
            var text = node.nodeValue, lower = text.toLowerCase(), pos = 0;
            while ((pos = lower.indexOf(q, pos)) >= 0 && ranges.length < 1000) {
              var r = document.createRange();
              r.setStart(node, pos);
              r.setEnd(node, pos + q.length);
              ranges.push(r);
              pos += q.length;
            }
            node = null;
            if (ranges.length >= 1000) { finish(); return; }
          }
          report();
          setTimeout(chunk, 0);
        }
        chunk();
      },
      step: function(dir) {
        if (!ranges.length) { report(); return; }
        setCurrent((idx + dir + ranges.length) % ranges.length);
        report();
      },
      clear: function() {
        scanGen++;
        try {
          if (window.CSS && CSS.highlights) {
            CSS.highlights.delete('kumiko-find');
            CSS.highlights.delete('kumiko-find-current');
          }
        } catch (e) {}
        ranges = []; idx = 0; rectCache = []; prevIdx = -1; badgeNodes = [];
        clearMask();
      }
    };
  }
})();
`;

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
  var reportIcon = function(){
    try {
      var el = document.querySelector('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]');
      var href = el ? el.href : '/favicon.ico';
      var u = new URL(href, location.href).href;
      window.nsh.postMessage(JSON.stringify({ type: 'favicon', url: u }));
    } catch (e) {}
  };
  if (document.readyState === 'complete') reportIcon();
  else window.addEventListener('load', reportIcon);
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

  const findCount = signal(0);
  const findPos = signal(0);
  const findTextW = signal(0);
  const findFieldW = signal(240);
  let findFieldRef: any = null;
  // the in-page engine bootstraps itself once per page and reports count+pos
  const findExec = (op: string) => {
    try { web?.injectJavaScript(FIND_BOOTSTRAP + "\nwindow.__kumikoFind." + op); } catch {}
  };
  const doFind = () => {
    const q = findQuery();
    if (!q) { findExec("clear()"); return; }
    findExec("run(" + JSON.stringify(q) + ")");
  };
  const stepFind = (dir: 1 | -1) => {
    if (!findQuery()) return;
    findExec("step(" + dir + ")");
  };
  findSteppers.set(tabId, stepFind);
  const clearFind = () => findExec("clear()");
  // every close path (esc, button, keymap, switching tabs) drops the highlights
  let wasOpen = false;
  effect(() => {
    const open = findBar().open && findBar().tabId === tabId;
    if (!wasOpen && open) {
      findQuery.set("");
      findCount.set(0);
      findPos.set(0);
      clearFind();
    }
    if (wasOpen && !open) clearFind();
    wasOpen = open;
  });

  const t0 = tab();
  let rootRef!: any;
  return (
    <View
      ref={(r) => {
        rootRef = r;
        if (r) viewportRootRefs.set(tabId, r);
        else if (viewportRootRefs.get(tabId) === rootRef) viewportRootRefs.delete(tabId);
      }}
      class="flex-1 flex-col bg-background relative"
      style={{ margin: 4, borderRadius: 10, overflow: "hidden" }}
    >
      {/* per-viewport address bar */}
      <View class="flex-row items-center gap-1 px-2 py-1 border-b border-border bg-background">
        <IconBtn label="◀" dim={!nav()?.canGoBack} onPress={() => nav()?.canGoBack && web?.goBack()} />
        <IconBtn label="▶" dim={!nav()?.canGoForward} onPress={() => nav()?.canGoForward && web?.goForward()} />
        <IconBtn label={nav()?.loading ? "✕" : "⟳"} onPress={() => (nav()?.loading ? web?.stopLoading() : web?.reload())} />
        <View class="flex-1">
          <Input
            ref={(r) => {
              addrInput = r;
              if (r) addrRefs.set(tabId, r);
              else addrRefs.delete(tabId);
            }}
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
        {(() => { const l = layout(); return l && allGroupsInCenter(l).length > 1; })() && (
          <IconBtn label="⧉" onPress={() => {
            const l = layout();
            if (!l) return;
            const g = findGroupOfPanel(centerOf(l), panelKey(tabId));
            if (g) unsplitGroup(g.id as number);
          }} />
        )}
        <IconBtn label="◫" onPress={() => {
          const nid = splitViewportWithNewTab(tabId, "horizontal");
          if (nid) setTimeout(() => { try { addrRefs.get(nid)?.focus?.(); } catch {} }, 100);
        }} />
        <IconBtn label="⬒" onPress={() => {
          const nid = splitViewportWithNewTab(tabId, "vertical");
          if (nid) setTimeout(() => { try { addrRefs.get(nid)?.focus?.(); } catch {} }, 100);
        }} />
      </View>
      {/* find bar */}
      {findOpen() && (
        <View class="flex-row items-center gap-1 px-2 py-1 border-b border-border bg-muted" captureKeys={["escape"] as any}>
          <View
            class="flex-1"
            style={{ position: "relative" }}
            ref={(r) => { findFieldRef = r; }}
          >
            <View
              ref={(r) => {
                if (!r) return;
                setTimeout(async () => {
                  try {
                    const [m, p] = await Promise.all([findFieldRef?.measure(), r.measure()]);
                    if (m && p) {
                      const w = p.pagePosition.x - m.pagePosition.x;
                      if (w > 40) findFieldW.set(w);
                    }
                  } catch {}
                }, 60);
              }}
              style={{ position: "absolute", right: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
            />
            <Input
              class="h-6 px-2 text-sm rounded bg-background text-foreground"
              placeholder="Find in page"
              onContentSizeChange={(e) => findTextW.set(e.size.width)}
              autoFocus
              defaultValue=""
              submitBehavior="submit"
              onChange={(e) => {
                findQuery.set(e.value);
                if (findScanTimer) clearTimeout(findScanTimer);
                findScanTimer = setTimeout(doFind, 150);
              }}
              onSubmit={() => (findPos() === 0 ? doFind() : stepFind(1))}
              onKeyPress={(e) => {
                // a bare escape in a field reaches key_press before AppKit spends it on blur
                if (e.key === "Escape") { clearFind(); findBar.set({ tabId: null, open: false }); }
              }}
              onFocus={() => {
                // the input's submit eats shift+return as a plain return, so both
                // directions are bound here while focused; "always" reaches into
                // the input, and the newest binding wins over the app-wide one
                unbindFindKeys?.();
                unbindFindKeys = keymap.bind({
                  "enter": () => (findPos() === 0 ? doFind() : stepFind(1)),
                  "shift+enter": () => stepFind(-1),
                }, { when: "always" } as any);
              }}
              onBlur={() => { unbindFindKeys?.(); unbindFindKeys = null; }}
            />
            {/* invisible mirror of the query: its layout measures trailing whitespace too,
                which the input's own content size trims (the count then overlapped the text) */}
            <Text
              class="text-sm"
              style={{ position: "absolute", left: 0, top: -100, opacity: 0, pointerEvents: "none" }}
              onTextLayout={(e) => {
                const w = e.lines[0]?.bounds?.size?.width;
                if (typeof w === "number" && isFinite(w)) findTextW.set(w);
              }}
            >
              {findQuery() || " "}
            </Text>
            {findQuery() && (
              <Text
                class="text-xs text-muted-foreground"
                style={{
                  position: "absolute",
                  left: Math.min(10 + findTextW() + 6, findFieldW() - 44),
                  top: 5, opacity: 0.7, fontVariant: ["tabular-nums"], pointerEvents: "none",
                }}
              >
                {findCount() === 0 ? "0/0" : `${findPos()}/${findCount()}`}
              </Text>
            )}
          </View>
          <IconBtn label="✕" onPress={() => { clearFind(); findBar.set({ tabId: null, open: false }); }} />
        </View>
      )}
      {/* web content */}
      <View class="flex-1">
        <WebView
          ref={(r) => {
            web = r;
            if (r) webviews.set(tabId, r);
            else webviews.delete(tabId);
          }}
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
              } else if (m?.type === "favicon" && typeof m.url === "string") {
                const tt = tab();
                if (tt && tt.favicon !== m.url) updateTab(tabId, { favicon: m.url });
              } else if (m?.type === "findcount" && typeof m.count === "number") {
                findCount.set(m.count);
                if (typeof m.pos === "number") findPos.set(m.pos);
              }
            } catch {}
          }}
        />
      </View>
      {/* bottom-right probe: drag hit-testing derives this viewport's size from its position */}
      <View
        ref={(r) => {
          if (r) viewportProbeRefs.set(tabId, r);
          else viewportProbeRefs.delete(tabId);
        }}
        class="absolute"
        style={{ right: 0, bottom: 0, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
      />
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
  const panX = createAnimatedValue(0);
  const panY = createAnimatedValue(0);

  const copySelection = async () => {
    const ids = selectedTabIds();
    const list = ids.size && ids.has(props.tabId) ? [...ids] : [props.tabId];
    const text = list.map((id) => tabs()[id]?.url).filter(Boolean).join("\n");
    if (text) await Clipboard.writeText(text);
  };

  const pasteBelow = async () => {
    const text = await Clipboard.readText();
    if (!text) return;
    const urls = urlsOfClipboardText(text);
    if (urls.length) createTabsBelow(urls, props.tabId);
  };

  const openMenu = async (e: any) => {
    // a right-clicked row joins the selection when none is
    if (!selectedTabIds().has(props.tabId) && selectedTabIds().size === 0) {
      selectedTabIds.set(new Set([props.tabId]));
    }
    const n = Math.max(1, selectedTabIds().size);
    const clip = (await Clipboard.readText()) ?? "";
    const pasteCount = urlsOfClipboardText(clip).length;
    Menu.popup([
      { label: n > 1 ? `Copy ${n} URLs` : "Copy URL", onSelect: copySelection },
      { label: "Paste Copied URLs Below", disabled: pasteCount === 0, onSelect: pasteBelow },
      { type: "separator" },
      ...(tt.kind === "normal"
        ? [
            n > 1
              ? { label: `Sleep ${n} Tabs`, onSelect: () => { for (const id of selectedTabIds()) sleepTab(id); selectedTabIds.set(new Set()); } }
              : { label: "Sleep", onSelect: () => sleepTab(props.tabId) },
            { label: "Close", destructive: true, onSelect: () => closeTab(props.tabId) },
          ]
        : [{ label: "Sleep", onSelect: () => sleepTab(props.tabId) }]),
    ], e?.pagePosition);
  };

  const hovered = signal(false);
  // on screen in some viewport right now (each split group has one active panel)
  const onScreen = () => {
    const l = layout();
    if (!l) return false;
    const key = panelKey(props.tabId);
    return allGroupsInCenter(l).some((g) => (g.panels ?? [])[(g.activeIndex ?? 0)] === key);
  };
  return (
    <View
      class={
        "flex-row items-center gap-1.5 px-2 py-1 rounded " +
        (sel() ? "bg-primary/20 " : onScreen() ? "bg-primary/10 " : "hover:bg-muted ") +
        (tt.sleeping ? "opacity-50" : "")
      }
      style={{ cursor: "default" }}
      pan={{ x: panX, y: panY }}
      onPanStart={(e) => startListDrag(props.tabId, e, panX, panY)}
      onPanEnd={(e) => endListDrag(props.tabId, e)}
      onContextMenu={openMenu}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      ref={(r) => {
        if (r) rowRefs.set(props.tabId, r);
        else rowRefs.delete(props.tabId);
      }}
    >
      {tt.favicon ? (
        <Image src={tt.favicon} style={{ width: 14, height: 14, borderRadius: 2 }} />
      ) : (
        <View style={{ width: 14, height: 14 }} />
      )}
      <View class="flex-1" onPress={(e) => {
        if (e?.modifiers?.shift) {
          selectRangeTo(props.tabId);
        } else if (e?.modifiers?.platform) {
          toggleSelect();
          selectionAnchor.set(props.tabId);
        } else if (e?.modifiers?.alt) {
          const g = targetGroupId();
          if (g != null) moveTabToGroup(props.tabId, g);
        } else {
          selectedTabIds.set(new Set());
          selectionAnchor.set(props.tabId);
          activateTab(props.tabId);
        }
      }}>
        <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>
          {tt.sleeping ? "💤 " : ""}
          {tt.title || tt.url || "New tab"}
        </Text>
      </View>
      {tt.kind === "normal" && hovered() && (
        <Button
          onPress={() => sleepTab(props.tabId)}
          class="px-1 rounded hover:bg-background"
          accessibilityLabel="Sleep tab"
        >
          <Text class="text-xs text-muted-foreground">💤</Text>
        </Button>
      )}
      {tt.kind === "normal" && hovered() && (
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
    Object.values(tabs())
      .filter((t) => t.kind === "pinned" && t.spaceId === activeSpaceId())
      .sort((a, b) => a.order - b.order);
  const normals = () =>
    Object.values(tabs())
      .filter((t) => t.kind === "normal" && t.spaceId === activeSpaceId())
      .sort((a, b) => a.order - b.order);
  const selCount = () => selectedTabIds().size;

  const sleepSelected = () => {
    for (const id of selectedTabIds()) sleepTab(id);
    selectedTabIds.set(new Set());
  };

  // insertion-indicator placement: the drag hit-test counts stationary rows
  // only, so a line belongs before the stationary row whose count matches
  const lineBefore = (section: string, rowId: string) => {
    const d = listDrag();
    const r = d?.reorder;
    if (!d || !r || r.section !== section) return false;
    const movers = dragMovers(d);
    if (movers.has(rowId)) return false;
    const rows = section === "pinned" ? pinned() : normals();
    let si = 0;
    for (const row of rows) {
      if (row.id === rowId) break;
      if (!movers.has(row.id)) si++;
    }
    return si === r.index;
  };
  const lineAtEnd = (section: string) => {
    const d = listDrag();
    const r = d?.reorder;
    if (!d || !r || r.section !== section) return false;
    const movers = dragMovers(d);
    const rows = section === "pinned" ? pinned() : normals();
    const count = rows.filter((x) => !movers.has(x.id)).length;
    return count === r.index;
  };
  const lastRowId = (section: string) => {
    const rows = section === "pinned" ? pinned() : normals();
    return rows.length ? rows[rows.length - 1].id : null;
  };
  // absolutely positioned so it never pushes rows around: it paints in the gap
  const DropLine = (props: { at: "top" | "bottom" }) => (
    <View
      class="bg-primary"
      style={{
        position: "absolute", left: 4, right: 4, height: 2, borderRadius: 1,
        ...(props.at === "top" ? { top: -1 } : { bottom: -1 }),
      }}
    />
  );

  return (
    <View class="flex-1 flex-col bg-background" style={{ marginLeft: 4, marginRight: 4, marginBottom: 4, paddingLeft: 4, paddingRight: 4, paddingBottom: 12, borderBottomLeftRadius: 10, borderBottomRightRadius: 10, overflow: "hidden" }}>
      {/* spaces */}
      <View class="flex-row flex-wrap items-center gap-1 px-2 py-1">
        {spaces().map((s) => (
          <Button onPress={() => switchSpace(s.id)} class={"px-1.5 py-0.5 rounded " + (s.id === activeSpaceId() ? "bg-accent" : "hover:bg-muted")} accessibilityLabel={s.name}>
            <Text class="text-base">{s.icon}</Text>
          </Button>
        ))}
        <Button onPress={() => createSpace(`Space ${spaces().length + 1}`, "✨")} class="px-1.5 py-0.5 rounded hover:bg-muted" accessibilityLabel="New space">
          <Text class="text-sm text-muted-foreground">+</Text>
        </Button>
      </View>
      <Scroll
        class="flex-1"
        onContextMenu={async (e) => {
          const clip = (await Clipboard.readText()) ?? "";
          const pasteCount = urlsOfClipboardText(clip).length;
          Menu.popup([
            {
              label: "Paste Copied URLs",
              disabled: pasteCount === 0,
              onSelect: async () => {
                const urls = urlsOfClipboardText(clip);
                if (urls.length) createTabsBelow(urls, null);
              },
            },
          ], e?.pagePosition);
        }}
      >
        <View class="flex-col gap-0.5 p-1">
          {pinned().length > 0 && (
            <View class="flex-col gap-0.5">
              <Text class="px-2 pt-1 text-xs text-muted-foreground">Pinned</Text>
              {pinned().map((t) => (
                <View class="flex-col" style={{ position: "relative" }}>
                  {lineBefore("pinned", t.id) && <DropLine at="top" />}
                  <TabRow tabId={t.id} />
                  {lineAtEnd("pinned") && lastRowId("pinned") === t.id && <DropLine at="bottom" />}
                </View>
              ))}
              <View class="h-px bg-border my-1" />
            </View>
          )}
          {normals().map((t) => (
            <View class="flex-col" style={{ position: "relative" }}>
              {lineBefore("normal", t.id) && <DropLine at="top" />}
              <TabRow tabId={t.id} />
              {lineAtEnd("normal") && lastRowId("normal") === t.id && <DropLine at="bottom" />}
            </View>
          ))}
        </View>
      </Scroll>
    </View>
  );
}

// ---------------- favorites panel ----------------

// favicon for a favorite: the harvested one, else the host's /favicon.ico
// convention, else a letter tile once even that fails to load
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

// insertion-line helpers for the favorites grid, mirroring the vertical list's
function favLineBefore(rowId: string): boolean {
  const d = listDrag();
  const r = d?.reorder;
  if (!d || !r || r.section !== "favorite") return false;
  const rows = Object.values(tabs()).filter((x) => x.kind === "favorite").sort((a, b) => a.order - b.order);
  let si = 0;
  for (const row of rows) {
    if (row.id === rowId) break;
    if (row.id !== d.tabId) si++;
  }
  return si === r.index;
}
function favLineAtEnd(): boolean {
  const d = listDrag();
  const r = d?.reorder;
  if (!d || !r || r.section !== "favorite") return false;
  const count = Object.values(tabs()).filter((x) => x.kind === "favorite" && x.id !== d.tabId).length;
  return count === r.index;
}

function FavItem(props: { tabId: string; index: number }) {
  const tt = () => tabs()[props.tabId];
  const panX = createAnimatedValue(0);
  const panY = createAnimatedValue(0);
  const lastId = () => {
    const rows = Object.values(tabs()).filter((x) => x.kind === "favorite").sort((a, b) => a.order - b.order);
    return rows.length ? rows[rows.length - 1].id : null;
  };
  return (
    <View style={{ position: "relative" }}>
      {favLineBefore(props.tabId) && (
        <View class="bg-primary" style={{ position: "absolute", top: 0, bottom: 0, left: -2, width: 2, borderRadius: 1 }} />
      )}
      {favLineAtEnd() && lastId() === props.tabId && (
        <View class="bg-primary" style={{ position: "absolute", top: 0, bottom: 0, right: -2, width: 2, borderRadius: 1 }} />
      )}
      <View
        pan={{ x: panX, y: panY }}
        onPanStart={(e) => startListDrag(props.tabId, e, panX, panY)}
        onPanEnd={(e) => endListDrag(props.tabId, e)}
        ref={(r) => {
          if (r) favRefs.set(props.tabId, r);
          else favRefs.delete(props.tabId);
        }}
      >
        <Button onPress={() => activateTab(props.tabId)} class="flex-col items-center w-9 py-1 rounded hover:bg-muted" accessibilityLabel={tt()?.title || tt()?.url || ""}>
          <FavIcon tab={tt()} />
        </Button>
      </View>
    </View>
  );
}

export function FavoritesPanel() {
  const favs = () => Object.values(tabs()).filter((t) => t.kind === "favorite").sort((a, b) => a.order - b.order);
  return (
    <View
      class="flex-1 flex-col bg-background"
      style={{ position: "relative", marginLeft: 4, marginRight: 4, marginBottom: 4, borderBottomLeftRadius: 10, borderBottomRightRadius: 10, overflow: "hidden" }}
      ref={(r) => { favoritesRootRef.current = r; }}
    >
      <Scroll class="max-h-40">
        <View class="flex-row flex-wrap gap-1 px-3 pb-3 pt-1">
          {favs().map((t, i) => (
            <FavItem tabId={t.id} index={i} />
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
export const commandBarOpen = signal(false);
export const commandQuery = signal("");

export function openCommandBar() {
  commandQuery.set("");
  commandBarOpen.set(true);
}

function queryToUrl(q: string): string {
  const t = q.trim();
  if (/^https?:\/\//i.test(t)) return t;
  if (/^[^\s]+\.[^\s]{2,}$/.test(t)) return "https://" + t;
  return "https://www.google.com/search?q=" + encodeURIComponent(t);
}

// computed inside the JSX expression so it re-evaluates with the query: the
// action row embeds the query verbatim, so the native filter never hides it
function paletteItems() {
  const q = commandQuery();
  const action = {
    id: "open",
    label: q.trim() ? 'Open "' + q.trim() + '"' : "New Tab",
    keywords: [] as string[],
    group: "Actions",
  };
  const tabItems = Object.values(tabs())
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    .map((t) => ({
      id: "tab:" + t.id,
      label: t.title || t.url || "New tab",
      keywords: [t.url, t.kind === "favorite" ? "favorite" : ""].filter(Boolean) as string[],
      group: "Tabs",
    }));
  return [action, ...tabItems];
}

export function CommandPaletteOverlay() {
  return (
    <If when={commandBarOpen()}>
      <View class="absolute inset-0 flex-col items-center justify-center" style={{ zIndex: 1000 }}>
        <View class="absolute inset-0 bg-black/40" onPress={() => commandBarOpen.set(false)} />
        <View class="w-[560px] rounded-xl bg-background border border-border shadow-lg overflow-hidden" style={{ maxHeight: 420 }}>
          <Command
            autoFocus
            items={paletteItems()}
            query={commandQuery()}
            onQueryChange={(e) => commandQuery.set(e.query)}
            onSelect={(e) => {
              const id = e.id;
              commandBarOpen.set(false);
              if (id === "open") {
                const qq = commandQuery().trim();
                createTab(qq ? queryToUrl(qq) : "");
              } else if (id.startsWith("tab:")) {
                activateTab(id.slice(4));
              }
            }}
            onCancel={() => commandBarOpen.set(false)}
            placeholder="Search tabs or enter a URL"
            accessibilityLabel="Command bar"
            searchBarClass="flex-row items-center gap-2 px-3 py-2.5 border-b border-border"
            searchClass="flex-1 text-sm text-foreground"
            listClass="max-h-72"
            itemClass="px-3 py-1.5 mx-1 text-sm text-foreground rounded-md focus:bg-accent"
            groupClass="px-3 pt-2 pb-1 text-xs text-muted-foreground"
            empty={<Text class="px-3 py-3 text-sm text-muted-foreground">No matching tabs</Text>}
          />
        </View>
      </View>
    </If>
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
