// browsing history: one entry per committed navigation, kept under its own
// storage key so the v4 session blob stays untouched. entries are newest
// first, capped, and never leave the device.
import { Storage, signal } from "nsh";
import { booted, isIncognitoTab, newId, tabs } from "./state";

export interface HistoryEntry {
  id: string;
  url: string;
  title: string;
  visitedAt: number;
  spaceId: string;
  // the tab that produced the visit; ids are not stable across restarts,
  // it only serves the same-tab dedupe below
  tabId: string;
}

export const history = signal<HistoryEntry[]>([]);

const HISTORY_KEY = "kumiko-history-v1";
const HISTORY_CAP = 2000;

let saveTimer: any = null;
function scheduleHistorySave() {
  if (!booted()) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    Storage.setItem(HISTORY_KEY, JSON.stringify(history()));
  }, 400);
}

function recordable(url: string): boolean {
  return !!url && !url.startsWith("about:");
}

function recordableForTab(tabId: string, url: string): boolean {
  return recordable(url) && !isIncognitoTab(tabs()[tabId]);
}

function titleRecordableForTab(tabId: string, title: string): boolean {
  return !!title && !isIncognitoTab(tabs()[tabId]);
}

// a committed navigation (or a tab created straight onto a url). the same tab
// reporting its current url again — title settle, reload, a redirect back —
// refreshes the entry's title instead of stacking duplicates
export function recordVisit(tabId: string, url: string, title: string, spaceId: string, visitedAt: number = Date.now()) {
  if (!recordableForTab(tabId, url)) return;
  const cur = history();
  const last = cur.find((e) => e.tabId === tabId);
  if (last && last.url === url) {
    if (spaceId !== last.spaceId || (title && title !== last.title)) {
      history.set(cur.map((e) => (e.id === last.id ? { ...e, title: title || e.title, spaceId } : e)));
      scheduleHistorySave();
    }
    return;
  }
  history.set([{ id: newId(), url, title, visitedAt, spaceId, tabId }, ...cur].slice(0, HISTORY_CAP));
  scheduleHistorySave();
}

// a late title report for the tab's current page fills in the matching entry
export function updateVisitTitle(tabId: string, url: string, title: string) {
  if (!titleRecordableForTab(tabId, title)) return;
  const cur = history();
  const e = cur.find((x) => x.tabId === tabId);
  if (!e || e.url !== url || e.title === title) return;
  history.set(cur.map((x) => (x.id === e.id ? { ...x, title } : x)));
  scheduleHistorySave();
}

function sanitizeList(raw: unknown): HistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: HistoryEntry[] = [];
  for (const item of raw) {
    if (out.length >= HISTORY_CAP) break;
    const e = item as Partial<HistoryEntry> | null;
    if (!e || typeof e.url !== "string" || !recordable(e.url)) continue;
    out.push({
      id: typeof e.id === "string" && e.id ? e.id : newId(),
      url: e.url,
      title: typeof e.title === "string" ? e.title : "",
      visitedAt: typeof e.visitedAt === "number" ? e.visitedAt : 0,
      spaceId: typeof e.spaceId === "string" ? e.spaceId : "",
      tabId: typeof e.tabId === "string" ? e.tabId : "",
    });
  }
  return out;
}

export async function loadHistory() {
  try {
    const raw = await Storage.getItem(HISTORY_KEY);
    if (raw) history.set(sanitizeList(JSON.parse(raw)));
  } catch {}
}
