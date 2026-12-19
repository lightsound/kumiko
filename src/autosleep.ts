// pure auto-sleep selection: store.ts collects the live sets and this module
// decides which rows are due, so the exclusion rules are testable without NSH.
export interface AutoSleepRow {
  id: string;
  kind: string;
  sleeping: boolean;
  lastActiveAt: number;
  incognito?: boolean;
}

export function autoSleepExempt(
  id: string,
  activeIds: ReadonlySet<string>,
  downloadingIds: ReadonlySet<string>,
  mediaPlayingIds: ReadonlySet<string>,
  mediaCaptureIds: ReadonlySet<string>,
): boolean {
  return [activeIds, downloadingIds, mediaPlayingIds, mediaCaptureIds].some((ids) => ids.has(id));
}

function sleepableRow(t: AutoSleepRow): boolean {
  return !t.sleeping && t.kind === "normal" && !t.incognito;
}

export function autoSleepDueIds(
  rows: Iterable<AutoSleepRow>,
  activeIds: ReadonlySet<string>,
  downloadingIds: ReadonlySet<string>,
  mediaPlayingIds: ReadonlySet<string>,
  mediaCaptureIds: ReadonlySet<string>,
  now: number,
  thresholdMs: number,
): string[] {
  const due: string[] = [];
  for (const t of rows) {
    if (!sleepableRow(t)) continue;
    if (!t.lastActiveAt) continue;
    if (autoSleepExempt(t.id, activeIds, downloadingIds, mediaPlayingIds, mediaCaptureIds)) continue;
    if (now - t.lastActiveAt > thresholdMs) due.push(t.id);
  }
  return due;
}
