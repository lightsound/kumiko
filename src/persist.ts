// save/load of the whole app state, plus the first-run seed. depends only
// on the leaf state module; the operations in store.ts drive scheduleSave
// as they mutate.
import { Storage } from "nsh";
import type { DockAreaLayout } from "nsh/base";
import {
  TabEntity, Space, ClosedTab, tabs, spaces, activeSpaceId, layout, booted, closedStack,
  newId, newOrder, seedOrderSeq, ensureNodeIds,
} from "./state";
import { loadHistory } from "./history";
import { searchEngine, searchEngineIdFrom } from "./searchengine";

const SAVE_KEY = "kumiko-state-v4";
const CLOSED_KEY = "kumiko-closed-v1";
const CLOSED_CAP = 25;

interface Persisted {
  tabs: Record<string, TabEntity>;
  spaces: Space[];
  activeSpaceId: string;
  layout: DockAreaLayout | null;
  searchEngine?: string;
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
      searchEngine: searchEngine(),
    };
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
  await loadHistory();
  searchEngine.set(searchEngineIdFrom(saved));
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
