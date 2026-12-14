import { batch, signal } from "nsh";
import { Window, type WindowOptions, type WindowRef } from "nsh/desktop";
import { BrowserWindow, defaultBrowserWindowLayout } from "./browser-window";
import { requestWindowClose } from "./closeflow";
import { cleanupWindowDragState } from "./dnd";
import { saveNow } from "./persist";
import { allGroupsInCenter, createTab, panelKey } from "./store";
import { spaces } from "./state";
import {
  claimTabInWindow, createBrowserWindowModel, ensureMainBrowserWindow, lastFocusedBrowserWindowId,
  noteBrowserWindowFocused, orderedWindowModels, registerBrowserWindow, releaseTabsOfWindow,
  setBrowserWindowRef, unregisterBrowserWindow, windowModels,
  type BrowserWindowModel, type WindowId,
} from "./windows";

export const mainBrowserWindowOpen = signal(false);

let windowSequence = 0;
const listenedBrowserWindows = new Set<WindowId>();

function allocateBrowserWindowId(): WindowId {
  for (;;) {
    windowSequence += 1;
    const id = `win:${Date.now()}-${windowSequence}`;
    if (!windowModels()[id] && !Window.get(id)) return id;
  }
}

function freshWindowSpaceId(): string {
  const preferred = windowModels()[lastFocusedBrowserWindowId()] ?? windowModels().main;
  return preferred?.activeSpaceId() || spaces()[0]?.id || "";
}

function prepareFreshTabLayout(model: BrowserWindowModel) {
  batch(() => {
    const tabId = createTab("", { activate: false }, model.id);
    const nextLayout = defaultBrowserWindowLayout(panelKey(tabId));
    claimTabInWindow(tabId, model.id);
    model.layout.set(nextLayout);
    model.focusedGroupId.set(allGroupsInCenter(nextLayout)[0]?.id ?? null);
  });
}

function createFreshBrowserWindowModel(windowId: WindowId): BrowserWindowModel {
  return batch(() => {
    const model = registerBrowserWindow(createBrowserWindowModel(windowId));
    model.activeSpaceId.set(freshWindowSpaceId());
    prepareFreshTabLayout(model);
    return model;
  });
}

function browserWindowOptions(windowId: WindowId): WindowOptions {
  return {
    id: windowId,
    title: "kumiko",
    kind: "normal",
    defaultSize: { width: 1280, height: 900 },
    titleBar: { style: "hidden" },
    restoreBounds: true,
    closeOnPress: false,
  };
}

function listenToBrowserWindow(ref: WindowRef, windowId: WindowId) {
  if (listenedBrowserWindows.has(windowId)) return;
  listenedBrowserWindows.add(windowId);
  ref.on("closePress", () => closeBrowserWindow(windowId));
  ref.on("focusChange", (event) => {
    if (event.focused) noteBrowserWindowFocused(windowId);
  });
}

function openBrowserWindow(windowId: WindowId): WindowRef | null {
  const model = windowModels()[windowId];
  if (!model) return null;
  const ref = Window.open(
    () => <BrowserWindow windowId={windowId} />,
    browserWindowOptions(windowId),
  );
  if (model.ref !== ref) listenToBrowserWindow(ref, windowId);
  setBrowserWindowRef(windowId, ref);
  if (ref.state()?.focused) noteBrowserWindowFocused(windowId);
  return ref;
}

export function openRestoredBrowserWindows(windows: readonly { id: WindowId }[]) {
  if (windows.some((window) => window.id === "main")) {
    ensureMainBrowserWindow();
    mainBrowserWindowOpen.set(true);
  }
  for (const window of windows) {
    if (window.id !== "main" && windowModels()[window.id]) openBrowserWindow(window.id);
  }
}

function resetFreshMainWindowModel(model: BrowserWindowModel) {
  batch(() => {
    if (!spaces().some((space) => space.id === model.activeSpaceId())) model.activeSpaceId.set(spaces()[0]?.id ?? "");
    model.arrangementsBySpace.set({});
    model.selectedTabIds.set(new Set());
    model.selectionAnchor.set(null);
    model.commandPaletteOpen.set(false);
    model.commandPaletteQuery.set("");
    model.commandPalettePrivate.set(false);
    model.commandPaletteHighlight.set(null);
  });
}

function openFreshMainBrowserWindow(): WindowId {
  batch(() => {
    const model = ensureMainBrowserWindow();
    resetFreshMainWindowModel(model);
    prepareFreshTabLayout(model);
    mainBrowserWindowOpen.set(true);
  });
  return "main";
}

export function openNewBrowserWindow(): WindowId {
  if (!orderedWindowModels().length) return openFreshMainBrowserWindow();
  const windowId = allocateBrowserWindowId();
  createFreshBrowserWindowModel(windowId);
  openBrowserWindow(windowId);
  return windowId;
}

function finalizeBrowserWindowClose(windowId: WindowId): BrowserWindowModel | null {
  if (!windowModels()[windowId]) return null;
  const model = batch(() => {
    releaseTabsOfWindow(windowId);
    const unregistered = unregisterBrowserWindow(windowId);
    if (!unregistered) return null;
    listenedBrowserWindows.delete(windowId);
    cleanupWindowDragState(windowId);
    return unregistered;
  });
  if (!model) return null;
  saveNow();
  return model;
}

function closeWindowSurface(model: BrowserWindowModel) {
  if (model.id === "main") {
    mainBrowserWindowOpen.set(false);
    return;
  }
  (model.ref ?? Window.get(model.id))?.close();
}

export function closeBrowserWindow(windowId: WindowId) {
  const model = windowModels()[windowId];
  if (!model || model.closing) return;
  requestWindowClose(windowId, () => {
    const current = windowModels()[windowId];
    if (!current || current.closing) return;
    current.closing = true;
    const closed = finalizeBrowserWindowClose(windowId);
    if (closed) closeWindowSurface(closed);
  });
}

export function handleApplicationReopen() {
  const openModels = orderedWindowModels();
  if (!openModels.length) {
    openFreshMainBrowserWindow();
    return;
  }
  const preferred = openModels.find((model) => model.id === lastFocusedBrowserWindowId()) ?? openModels[openModels.length - 1];
  if (preferred.id === "main") {
    mainBrowserWindowOpen.set(true);
    (preferred.ref ?? Window.get("main"))?.focus();
    return;
  }
  openBrowserWindow(preferred.id);
}
