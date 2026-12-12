// automatic recovery from a dead web content process
// (ERR_NSH_WEBVIEW_TERMINATED): the webview shows nothing until it reloads, so
// a crashed tab reloads itself — a few times per healthy stretch, spaced out,
// so a page that keeps killing its process does not reload forever. the count
// resets on each successful load.
const attempts = new Map<string, { count: number; at: number }>();

const MAX_ATTEMPTS = 3;
const MIN_INTERVAL_MS = 5_000;

// true when this tab may auto-recover now; records the attempt
export function claimRecovery(tabId: string, now: number = Date.now()): boolean {
  const st = attempts.get(tabId);
  if (st && (st.count >= MAX_ATTEMPTS || now - st.at < MIN_INTERVAL_MS)) return false;
  attempts.set(tabId, { count: (st?.count ?? 0) + 1, at: now });
  return true;
}

// a page loaded, or the panel went away: the next crash starts fresh
export function resetRecovery(tabId: string) {
  attempts.delete(tabId);
}
