// pure auto-sleep selection: store.ts collects the live sets and this module
// decides which rows are due, so the exclusion rules are testable without NSH.
export interface AutoSleepRow {
  id: string;
  kind: string;
  sleeping: boolean;
  lastActiveAt: number;
}

export function autoSleepExempt(
  id: string,
  activeIds: ReadonlySet<string>,
  downloadingIds: ReadonlySet<string>,
  mediaPlayingIds: ReadonlySet<string>,
): boolean {
  return activeIds.has(id) || downloadingIds.has(id) || mediaPlayingIds.has(id);
}

export function autoSleepDueIds(
  rows: Iterable<AutoSleepRow>,
  activeIds: ReadonlySet<string>,
  downloadingIds: ReadonlySet<string>,
  mediaPlayingIds: ReadonlySet<string>,
  now: number,
  thresholdMs: number,
): string[] {
  const due: string[] = [];
  for (const t of rows) {
    if (t.sleeping || t.kind !== "normal") continue;
    if (!t.lastActiveAt) continue;
    if (autoSleepExempt(t.id, activeIds, downloadingIds, mediaPlayingIds)) continue;
    if (now - t.lastActiveAt > thresholdMs) due.push(t.id);
  }
  return due;
}
