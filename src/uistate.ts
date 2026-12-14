// shared ui state helpers: row multi-selection in the vertical tab list. the
// selection itself lives on each browser-window model so a future second
// window never mirrors the rows chosen in another one.
import { tabs } from "./store";
import { windowOfTabOrNull, type BrowserWindowModel, type WindowId } from "./windows";

export type TabRowOwnershipState = "unowned" | "owned-here" | "owned-elsewhere";

// row ownership follows the live registered owner window. stale owner entries
// for a missing or sleeping tab, or whose window no longer exists, are
// deliberately indistinguishable from unowned: activation treats the tab as
// claimable in the invoking window.
function tabCanHaveRowOwner(tabId: string): boolean {
  const entity = tabs()[tabId];
  return entity != null && !entity.sleeping;
}

export function tabRowOwnershipState(tabId: string, windowId: WindowId): TabRowOwnershipState {
  if (!tabCanHaveRowOwner(tabId)) return "unowned";
  const owner = windowOfTabOrNull(tabId);
  if (!owner) return "unowned";
  return owner.id === windowId ? "owned-here" : "owned-elsewhere";
}

// every row of the window's active space in display order (pinned first, then normal)
function rowOrder(win: BrowserWindowModel): string[] {
  const mine = (kind: string) =>
    Object.values(tabs())
      .filter((t) => t.kind === kind && t.spaceId === win.activeSpaceId())
      .sort((a, b) => a.order - b.order)
      .map((t) => t.id);
  return [...mine("pinned"), ...mine("normal")];
}

// select the inclusive range between the window's anchor and `id`; falls back to the row alone without an anchor
export function selectRangeTo(win: BrowserWindowModel, id: string) {
  const rows = rowOrder(win);
  const anchor = win.selectionAnchor();
  const ai = rows.indexOf(anchor ?? "");
  const bi = rows.indexOf(id);
  if (ai < 0 || bi < 0) {
    win.selectedTabIds.set(new Set([id]));
    return;
  }
  const [lo, hi] = ai <= bi ? [ai, bi] : [bi, ai];
  win.selectedTabIds.set(new Set(rows.slice(lo, hi + 1)));
}
