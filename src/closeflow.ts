// best-effort close protection: the asynchronous close state machine.
//
// this module owns every user-initiated close request for normal tabs plus
// window-close and quit batching. it never probes sleeping or unmounted tabs
// (no live ref means an immediate commit), never mounts a webview to probe
// it, and always fails open toward close on timeouts, errors and malformed
// native results. the native webview owns only the tokened probe and guard;
// everything here is browser-chrome state the page cannot reach.
//
// fidelity: this is NOT standards beforeunload. the synthetic event is
// untrusted, pages can evade or abuse it, and final teardown still does not
// deliver a real unload pipeline. see AGENTS.md for the exact non-claims.
import { AlertDialog } from "nsh/base";
import { tabs, activeSpaceId, closeTab } from "./store";
import { webRefs } from "./webrefs";
import type { KumikoWebViewRef } from "./panels/kumiko-webview";

export type CloseSource =
  | "keyboard"
  | "menu"
  | "tab-button"
  | "context-menu"
  | "close-others"
  | "window-close"
  | "quit";

// the fixed tiny shape of the native closeProbe event is defined with the
// component in panels/kumiko-webview.tsx; events arrive here as unknown and
// are strictly validated before use. counts are diagnostic only; no
// page-controlled string or object ever crosses the boundary.
const PROBE_TIMEOUT_MS = 500;

type PendingEntry = {
  tabId: string;
  batchId: number;
  token: number;
  ref: KumikoWebViewRef;
  timer: ReturnType<typeof setTimeout> | null;
  guardEnded: boolean;
};

type BatchKind = "tabs" | "window" | "quit";

type Batch = {
  id: number;
  kind: BatchKind;
  probing: Set<string>;
  protectedIds: Set<string>;
  confirmShown: boolean;
  settled: boolean;
  // mass-close final actions; absent for independent tab batches
  leave?: () => void;
  stay?: () => void;
};

const pending = new Map<string, PendingEntry>();
const batches = new Map<number, Batch>();
let nextToken = 1;
let nextBatchId = 1;
// one mass close (window close or quit) at a time: both destroy every live
// document, so a second request coalesces into the operation already asking.
let massCloseActive = false;

// test seam, mirroring webnav's deps injection: production uses the real
// AlertDialog and the standard timeout; tests inject both.
export type CloseFlowHooks = {
  confirm?: (protectedCount: number) => Promise<boolean>;
  timeoutMs?: number;
};
let hooks: CloseFlowHooks = {};

export function setCloseFlowHooksForTests(next: CloseFlowHooks | null) {
  hooks = next ?? {};
}

export function resetCloseFlowStateForTests() {
  for (const entry of pending.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  pending.clear();
  batches.clear();
  massCloseActive = false;
  hooks = {};
}

// how many close operations are unresolved; harness/test introspection only.
export function closeFlowPendingCount(): number {
  return pending.size;
}

function timeoutMs(): number {
  return hooks.timeoutMs ?? PROBE_TIMEOUT_MS;
}

async function confirmCloseDefault(count: number): Promise<boolean> {
  const single = count === 1;
  const result = await AlertDialog.show({
    title: single ? "Leave this page?" : "Leave these pages?",
    description: single
      ? "This page may have unsaved changes. If you leave now, those changes may be lost."
      : `${count} pages may have unsaved changes. If you leave now, those changes may be lost.`,
    actions: [
      { label: "Stay", id: "stay", role: "cancel" },
      { label: "Leave", id: "leave", role: "destructive" },
    ],
    closeOnEscape: true,
  });
  return result.action === "leave";
}

function endGuardOnce(entry: PendingEntry) {
  if (entry.guardEnded) return;
  entry.guardEnded = true;
  try {
    entry.ref.endCloseProbe(entry.token);
  } catch {
    // a dead native object cannot receive the end; teardown clears the guard
  }
}

function removeEntry(entry: PendingEntry): Batch | null {
  if (entry.timer) clearTimeout(entry.timer);
  pending.delete(entry.tabId);
  const batch = batches.get(entry.batchId) ?? null;
  batch?.probing.delete(entry.tabId);
  batch?.protectedIds.delete(entry.tabId);
  return batch;
}

function commitClose(tabId: string) {
  try {
    closeTab(tabId);
  } catch {
    // the entity may already be gone; close must never throw back into a probe
  }
}

function finishBatch(batch: Batch, approved: boolean) {
  if (batch.settled) return;
  batch.settled = true;
  batches.delete(batch.id);
  if (batch.kind !== "tabs") massCloseActive = false;
  if (approved) batch.leave?.();
  else batch.stay?.();
}

async function confirmSafely(confirm: (count: number) => Promise<boolean>, count: number): Promise<boolean> {
  try {
    return (await confirm(count)) === true;
  } catch {
    return false;
  }
}

// the user answered: apply the decision to the entries still alive (some may
// have invalidated while the dialog was up; those already failed toward close)
async function confirmBatch(batch: Batch) {
  const leave = await confirmSafely(hooks.confirm ?? confirmCloseDefault, batch.protectedIds.size);
  if (batch.settled) return;
  for (const tabId of [...batch.protectedIds]) {
    const entry = pending.get(tabId);
    if (!entry) continue;
    if (leave) settleUnprotected(entry);
    else abandonEntry(entry);
  }
  finishBatch(batch, leave);
}

function checkBatchDone(batch: Batch) {
  if (batch.settled || batch.confirmShown || batch.probing.size > 0) return;
  if (batch.protectedIds.size === 0) {
    finishBatch(batch, true);
    return;
  }
  batch.confirmShown = true;
  void confirmBatch(batch);
}

// fail toward close: the probe proved nothing protective, or the document is
// already gone. tab batches commit the entity; mass-close batches just count
// the tab as resolved because their final action destroys everything at once.
function settleUnprotected(entry: PendingEntry) {
  endGuardOnce(entry);
  const batch = removeEntry(entry);
  if (batch?.kind === "tabs") commitClose(entry.tabId);
  if (batch) checkBatchDone(batch);
}

// the user chose to stay: end the guard exactly once and leave everything as
// it was. nothing is resurrected; the layout was never touched.
function abandonEntry(entry: PendingEntry) {
  endGuardOnce(entry);
  removeEntry(entry);
}

function settleProtected(entry: PendingEntry) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  const batch = batches.get(entry.batchId);
  if (!batch) {
    abandonEntry(entry);
    return;
  }
  batch.probing.delete(entry.tabId);
  batch.protectedIds.add(entry.tabId);
  checkBatchDone(batch);
}

function startProbe(tabId: string, ref: KumikoWebViewRef, batch: Batch) {
  const token = nextToken++;
  const entry: PendingEntry = {
    tabId,
    batchId: batch.id,
    token,
    ref,
    timer: null,
    guardEnded: false,
  };
  pending.set(tabId, entry);
  batch.probing.add(tabId);
  entry.timer = setTimeout(() => {
    const current = pending.get(tabId);
    if (current && current.token === token) settleUnprotected(current);
  }, timeoutMs());
  try {
    ref.beginCloseProbe(token);
  } catch {
    // a ref that cannot receive commands wraps a dead native object: there is
    // nothing left to protect
    settleUnprotected(entry);
  }
}

function newBatch(kind: BatchKind, leave?: () => void, stay?: () => void): Batch {
  const batch: Batch = {
    id: nextBatchId++,
    kind,
    probing: new Set(),
    protectedIds: new Set(),
    confirmShown: false,
    settled: false,
    leave,
    stay,
  };
  batches.set(batch.id, batch);
  return batch;
}

// probe every live target of one batch; missing refs commit immediately for
// tab batches. returns the batch so callers can finish empty batches.
function probeTargets(ids: string[], batch: Batch): Batch {
  for (const tabId of ids) {
    if (pending.has(tabId)) continue; // repeated close coalesces into the live probe
    const ref = webRefs.get(tabId) ?? null;
    if (!ref) {
      if (batch.kind === "tabs") commitClose(tabId);
      continue;
    }
    startProbe(tabId, ref, batch);
  }
  checkBatchDone(batch);
  return batch;
}

// keyboard/menu/tab-button/context-menu close of one normal tab
export function requestCloseTab(tabId: string, _source: CloseSource) {
  const t = tabs()[tabId];
  if (!t || t.kind !== "normal") return;
  if (pending.has(tabId)) return;
  requestCloseTabs([tabId], _source);
}

// independent close with one aggregate confirmation: unprotected tabs close
// as they resolve, protected tabs wait for one shared Stay/Leave answer. not
// transactional — closed tabs are never resurrected on Stay.
export function requestCloseTabs(ids: string[], _source: CloseSource) {
  const targets = [...new Set(ids)].filter((id) => {
    const t = tabs()[id];
    return t?.kind === "normal" && !pending.has(id);
  });
  if (targets.length === 0) return;
  probeTargets(targets, newBatch("tabs"));
}

// Close Other/Unselected: the active space's normal tabs outside the kept set
export function closeOthers(keepIds: Set<string>, source: CloseSource) {
  const sid = activeSpaceId();
  const ids = Object.values(tabs())
    .filter((t) => t.kind === "normal" && t.spaceId === sid && !keepIds.has(t.id))
    .map((t) => t.id);
  if (ids.length) requestCloseTabs(ids, source);
}

// every awake live document of any tab kind: window and quit teardown kill
// pinned and favorite webviews exactly like normal ones
function massCloseTargets(): string[] {
  return Object.values(tabs())
    .filter((t) => !t.sleeping && webRefs.has(t.id))
    .map((t) => t.id);
}

function requestMassClose(kind: BatchKind, leave: () => void, stay?: () => void) {
  if (massCloseActive) return; // repeated window-close/quit requests coalesce
  massCloseActive = true;
  const ids = massCloseTargets();
  if (ids.length === 0) {
    massCloseActive = false;
    leave();
    return;
  }
  probeTargets(ids, newBatch(kind, leave, stay));
}

// the main window's close button: probe everything awake, then either close
// for real or leave the window untouched. `close` is the window ref's close,
// which bypasses closeOnPress by design.
export function requestWindowClose(close: () => void) {
  requestMassClose("window", close);
}

// a quit request the app intercepted: probe everything awake, then either
// really quit or cancel the request. both callbacks come from the Application
// wiring in App.tsx so this module stays testable headless.
export function handleQuitRequest(quit: () => void, cancel: () => void) {
  requestMassClose("quit", quit, cancel);
}

function countOf(result: unknown, key: string): number {
  if (!result || typeof result !== "object") return -1;
  const value = (result as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : -1;
}

// the result object is valid only with the exact fixed shape: a boolean
// cancel plus the three diagnostic counts. anything page-influenced is not.
function validProbeResultShape(result: unknown): result is { cancel: boolean } {
  if (!result || typeof result !== "object") return false;
  return (
    typeof (result as Record<string, unknown>).cancel === "boolean" &&
    countOf(result, "framesProbed") >= 0 &&
    countOf(result, "inaccessibleFrames") >= 0 &&
    countOf(result, "errors") >= 0
  );
}

// strict fixed-shape validation: anything unexpected fails open rather than
// trusting page-influenced data. the token is the only correlation accepted.
function validateProbeEvent(payload: unknown): { token: number; cancel: boolean } | null {
  if (!payload || typeof payload !== "object") return null;
  const event = payload as Record<string, unknown>;
  if (typeof event.token !== "number" || !Number.isFinite(event.token)) return null;
  if (validProbeResultShape(event.result)) return { token: event.token, cancel: event.result.cancel };
  if (typeof event.error === "string") return { token: event.token, cancel: false };
  return null;
}

// the native probe answered. stale tokens (after timeout, invalidation or a
// superseding probe) are ignored; errors and malformed shapes fail open.
export function handleCloseProbeResult(tabId: string, payload: unknown) {
  const entry = pending.get(tabId);
  if (!entry) return;
  const validated = validateProbeEvent(payload);
  if (!validated) {
    // a malformed event on this webview's own channel still belongs to its one
    // pending probe; fail open rather than trusting it
    settleUnprotected(entry);
    return;
  }
  if (validated.token !== entry.token) return;
  if (validated.cancel) settleProtected(entry);
  else settleUnprotected(entry);
}

// cross-document navigation, load/process errors and unmount all invalidate a
// pending probe: the document it measured is gone or going, so close proceeds.
// invalidation never recreates a webview and never resurrects a closed tab.
export function invalidateCloseProbe(tabId: string, _reason: "navigation" | "error" | "unmounted") {
  const entry = pending.get(tabId);
  if (entry) settleUnprotected(entry);
}
