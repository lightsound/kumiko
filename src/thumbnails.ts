// sleep-wake snapshot thumbnails: capture triggering, the session-only wake
// markers the placeholder overlay keys on, and the narrow bridge to the
// native thumbnail file store. nothing here is persisted — files live under
// `<dataDir>/thumbnails` and entity state never references them.
//
// timing contract: captures are debounced after load/activation while the
// tab is visibly live, plus one best-effort refresh before sleep or favorite
// conversion removes the webview. sleep never waits for the async snapshot;
// an immediate wake may show the previous capture, which is the documented
// trade-off of never blocking teardown.
import { Thumbnails } from "kumiko-native";
import process from "process";
import { TabEntity, isIncognitoTab, tabs } from "./state";
import { webRefs } from "./webrefs";

// ---------------- wake markers (session-only) ----------------

// a marker means: this tab just transitioned sleeping→awake and its
// remounted webview has not yet finished or failed its first load. incognito
// tabs never enter the set at all, so the placeholder path never even reads
// the store for them.
const wokenTabs = new Set<string>();

// the exact transition the real wake paths produce, as pure logic so the
// store's choke point stays one line and tests pin the shape directly.
export function wakeTransitionMarksThumbnail(
  wasSleeping: boolean,
  patchSleeping: boolean | undefined,
  incognito: boolean,
): boolean {
  return wasSleeping && patchSleeping === false && !incognito;
}

export function markTabWoken(tabId: string) {
  wokenTabs.add(tabId);
}

// the store's patch choke point reports every tab patch here before applying
// it: exactly the real sleeping→awake transitions of non-incognito tabs mark.
// keeping the branch here instead of at the call site keeps the mutation
// verb itself one line, and the transition shape pinned by the truth-table
// tests.
export function noteTabPatchForWake(
  tab: Pick<TabEntity, "id" | "sleeping" | "incognito">,
  patchSleeping: boolean | undefined,
) {
  if (wakeTransitionMarksThumbnail(tab.sleeping, patchSleeping, isIncognitoTab(tab))) wokenTabs.add(tab.id);
}

export function clearTabWoken(tabId: string) {
  wokenTabs.delete(tabId);
}

export function tabWokenPending(tabId: string): boolean {
  return wokenTabs.has(tabId);
}

// ---------------- capture ----------------

// capture is a product decision the entity privacy bit gates, never the
// ref's: incognito is birth-only and never changes for a tab.
export function thumbnailCaptureAllowed(tab: Pick<TabEntity, "incognito"> | null | undefined): boolean {
  return !!tab && !isIncognitoTab(tab);
}

// test seam, mirroring the viewport's find-exec hook: production leaves this
// unset; the headless suite records exactly which capture requests the real
// gating produced. the hook fires after the incognito/entity gate, so its
// silence is the absence evidence.
let captureHook: ((tabId: string) => void) | null = null;
export function setThumbnailCaptureHookForTests(hook: ((tabId: string) => void) | null) {
  captureHook = hook;
}

// the actual command send, isolated so the gating above stays branch-light.
// never throws: a dead or already-unmounted ref cannot capture, and teardown
// paths call this blindly.
function sendCaptureCommand(tabId: string) {
  try {
    webRefs.get(tabId)?.captureThumbnail(tabId);
  } catch {
    // a dead ref cannot capture; teardown must never throw because of it
  }
}

// one fire-and-forget capture request for a live tab. never throws: callers
// are teardown paths (sleep, favorite conversion) that must not be disturbed
// by a dead or already-unmounted webview.
export function captureThumbnailNow(tabId: string) {
  if (!thumbnailCaptureAllowed(tabs()[tabId])) return;
  captureHook?.(tabId);
  sendCaptureCommand(tabId);
}

// ---------------- the narrow native file ops ----------------

// the file operations the shell wiring needs, with data-directory resolution
// inside the production implementation. tests substitute the whole seam —
// the closeflow hooks pattern — because headless contexts have no data
// directory, which would otherwise make invocation itself unobservable.
export interface ThumbnailFileOps {
  // the tab's stored capture as a data url, or null when missing, corrupt or
  // unreadable — the product meaning of every failure is "no placeholder"
  read(tabId: string): Promise<string | null>;
  // entity-death deletion, fire-and-forget; native also invalidates in-flight
  // captures so a completion racing close cannot recreate the file
  remove(tabId: string): void;
  // startup orphan sweep, fire-and-forget
  cleanup(keepTabIds: string[]): void;
}

// the fire-and-forget shape removal and the sweep share: resolve the data
// directory once, never throw, never let a failure escape into teardown
function withDataDir(fn: (dataDir: string) => Promise<unknown>): void {
  const dataDir = process.dataDir;
  if (!dataDir) return;
  void fn(dataDir).catch(() => {});
}

const nativeOps: ThumbnailFileOps = {
  read: async (tabId) => {
    const dataDir = process.dataDir;
    if (!dataDir) return null;
    try {
      return await Thumbnails.read(dataDir, tabId);
    } catch {
      return null;
    }
  },
  remove: (tabId) => withDataDir((dir) => Thumbnails.remove(dir, tabId)),
  cleanup: (keepTabIds) => withDataDir((dir) => Thumbnails.cleanup(dir, keepTabIds)),
};

let opsOverride: ThumbnailFileOps | null = null;
export function setThumbnailOpsForTests(ops: ThumbnailFileOps | null) {
  opsOverride = ops;
}

function fileOps(): ThumbnailFileOps {
  return opsOverride ?? nativeOps;
}

// the overlay's read: absence, corruption, a missing data directory and a
// rejected call all mean the same product thing — no placeholder.
export function readThumbnailDataUrl(tabId: string): Promise<string | null> {
  return fileOps().read(tabId);
}

// entity death deletes the file. the removal is fire-and-forget because
// teardown ordering cannot wait on a file, and it need not: the native
// generation invalidation is what actually keeps a racing completion from
// recreating it.
export function removeThumbnail(tabId: string) {
  fileOps().remove(tabId);
}

// the orphan sweep's keep set as pure logic: every live non-incognito tab id,
// awake or sleeping — an awake tab keeps its capture because it may sleep
// later without a fresher one.
export function thumbnailKeepIds(allTabs: Readonly<Record<string, Pick<TabEntity, "id" | "incognito">>>): string[] {
  return Object.values(allTabs)
    .filter((t) => !isIncognitoTab(t))
    .map((t) => t.id);
}

// startup sweep of files whose tab no longer exists: it must never delay
// boot, and failure only means orphans survive one launch.
export function cleanupOrphanThumbnails() {
  fileOps().cleanup(thumbnailKeepIds(tabs()));
}

// test teardown: wake markers are process state the next test must not inherit
export function resetThumbnailsForTests() {
  wokenTabs.clear();
  captureHook = null;
  opsOverride = null;
}
