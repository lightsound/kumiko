// shared ui state: row multi-selection in the vertical tab list. lives apart
// from the drag engine and the panels so both can import it without a cycle.
import { signal } from "nsh";
import { tabs, activeSpaceId } from "./store";

// multi-select in vertical tabs
export const selectedTabIds = signal<Set<string>>(new Set());
// range-selection anchor: the row last plain-clicked, as macOS lists keep it
export const selectionAnchor = signal<string | null>(null);

// every row of the active space in display order (pinned first, then normal)
export function rowOrder(): string[] {
  const mine = (kind: string) =>
    Object.values(tabs())
      .filter((t) => t.kind === kind && t.spaceId === activeSpaceId())
      .sort((a, b) => a.order - b.order)
      .map((t) => t.id);
  return [...mine("pinned"), ...mine("normal")];
}

// select the inclusive range between the anchor and `id`; falls back to the row alone without an anchor
export function selectRangeTo(id: string) {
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
