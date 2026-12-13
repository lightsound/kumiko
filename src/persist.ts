// save/load of the whole app state, plus the first-run seed. depends only
// on the leaf state module; the operations in store.ts drive scheduleSave
// as they mutate.
import { Storage } from "nsh";
import type { DockAreaLayout } from "nsh/base";
import {
  TabEntity, Space, ClosedTab, tabs, spaces, activeSpaceId, layout, booted, closedStack,
  newId, newOrder, seedOrderSeq, ensureNodeIds, tabIdOf,
} from "./state";
import { walkNodes } from "./tree";
import { loadHistory } from "./history";
import { loadDownloadRecords } from "./downloads";
import { searchEngine, searchEngineIdFrom, type SearchEngineId } from "./searchengine";
import { contentBlockingEnabled, contentBlockingEnabledFrom } from "./contentblocking";
import { loadSiteSettings } from "./sitesettings";
import { activateCachedContentBlockingRules } from "./contentblocking-update";

const SAVE_KEY = "kumiko-state-v4";
const CLOSED_KEY = "kumiko-closed-v1";
const CLOSED_CAP = 25;

export interface Persisted {
  tabs: Record<string, TabEntity>;
  spaces: Space[];
  activeSpaceId: string;
  layout: DockAreaLayout | null;
  searchEngine?: SearchEngineId;
  contentBlocking?: boolean;
}

function privateTabIdsOf(allTabs: Record<string, TabEntity>): Set<string> {
  const ids = new Set<string>();
  for (const [key, t] of Object.entries(allTabs)) {
    if (t.incognito) {
      ids.add(t.id);
      ids.add(key);
    }
  }
  return ids;
}

function panelKeyIsPrivate(key: string, privateIds: ReadonlySet<string>): boolean {
  const id = tabIdOf(key);
  return !!id && privateIds.has(id);
}

function tabPanelsOf(node: any): string[] | null {
  if (node.type !== "tabs") return null;
  if (!Array.isArray(node.panels)) return null;
  return node.panels;
}

function scrubTabPanels(node: any, privateIds: ReadonlySet<string>) {
  const panels = tabPanelsOf(node);
  if (!panels) return;
  node.panels = panels.filter((key) => !panelKeyIsPrivate(key, privateIds));
  node.activeIndex = Math.max(0, Math.min(node.panels.length - 1, node.activeIndex ?? 0));
}

function edgeLayout(current: DockAreaLayout, edge: "left" | "right" | "bottom") {
  return (current as any)[edge]?.layout;
}

// a persisted layout must not even carry a private tab's id. only those exact
// panel keys are stripped; unknown stale keys and tool panels keep the existing
// restore behavior. the copy leaves the live layout object untouched.
function scrubLayoutPrivateTabs(current: DockAreaLayout | null, privateIds: ReadonlySet<string>): DockAreaLayout | null {
  if (!current) return current;
  if (!privateIds.size) return current;
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(current));
  const scrub = (node: any) => scrubTabPanels(node, privateIds);
  walkNodes((copy as any).center, scrub);
  (["left", "right", "bottom"] as const).forEach((edge) => walkNodes(edgeLayout(copy, edge), scrub));
  return copy;
}

function scrubArrangementPrivateTabs(arrangement: string[][] | null, privateIds: ReadonlySet<string>): string[][] | null {
  if (!arrangement) return null;
  if (!privateIds.size) return arrangement;
  // an empty template is equivalent to none when the center is rebuilt.
  return arrangement
    .map((keys) => keys.filter((key) => !panelKeyIsPrivate(key, privateIds)))
    .filter((keys) => keys.length > 0);
}

// the serializable session, with private tabs absent in every representation:
// entity map, dock panels and per-space arrangement templates. restoring such a
// tab would both leak its identity and violate its non-persistent-store semantics.
export function sessionSnapshot(
  allTabs: Record<string, TabEntity>,
  allSpaces: Space[],
  currentActiveSpaceId: string,
  currentLayout: DockAreaLayout | null,
  engine: SearchEngineId,
  blockingEnabled = true,
): Persisted {
  const privateIds = privateTabIdsOf(allTabs);
  const persistentTabs: Record<string, TabEntity> = {};
  for (const [id, t] of Object.entries(allTabs)) if (!t.incognito) persistentTabs[id] = t;
  return {
    tabs: persistentTabs,
    spaces: allSpaces.map((space) => ({ ...space, arrangement: scrubArrangementPrivateTabs(space.arrangement, privateIds) })),
    activeSpaceId: currentActiveSpaceId,
    layout: scrubLayoutPrivateTabs(currentLayout, privateIds),
    searchEngine: engine,
    contentBlocking: blockingEnabled,
  };
}

let saveTimer: any = null;
export function scheduleSave() {
  if (!booted()) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const data = sessionSnapshot(tabs(), spaces(), activeSpaceId(), layout(), searchEngine(), contentBlockingEnabled());
    Storage.setItem(SAVE_KEY, JSON.stringify(data));
    Storage.setItem(CLOSED_KEY, JSON.stringify(closedStack()));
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

async function loadClosedStack(): Promise<ClosedTab[]> {
  try {
    const raw = await Storage.getItem(CLOSED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((c: any) => c && typeof c.url === "string")
      .slice(-CLOSED_CAP) as ClosedTab[];
  } catch {
    return [];
  }
}

export async function bootstrap() {
  console.log("bootstrap: start");
  const saved = await loadState();
  console.log("bootstrap: loaded", saved ? "saved state" : "fresh");
  closedStack.set(await loadClosedStack());
  await Promise.all([loadHistory(), loadSiteSettings(), loadDownloadRecords()]);
  searchEngine.set(searchEngineIdFrom(saved));
  contentBlockingEnabled.set(contentBlockingEnabledFrom(saved));
  // Local-cache activation of the downloaded ruleset. This never touches the
  // network; it only recompiles or reattaches what a previous user-initiated
  // update persisted. Awaiting it before `booted` keeps the first webview's
  // protection deterministic because no tab component exists yet.
  await activateCachedContentBlockingRules();
  if (saved && saved.spaces?.length) {
    // defensive restore-side filtering too: a hand-edited or development-build
    // blob marked incognito is never resurrected, even though current saves
    // already omit those tabs.
    const clean = sessionSnapshot(saved.tabs ?? {}, saved.spaces, saved.activeSpaceId, saved.layout, searchEngineIdFrom(saved), contentBlockingEnabledFrom(saved));
    const loaded = clean.tabs;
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
    spaces.set(clean.spaces);
    activeSpaceId.set(clean.activeSpaceId || clean.spaces[0].id);
    if (clean.layout) ensureNodeIds(clean.layout);
    layout.set(clean.layout ?? null);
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
