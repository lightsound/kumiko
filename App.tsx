// kumiko — a malleable browser. Root composition: bootstrap, application menu, window registry.
import { mount, effect } from "nsh";
import { Window, Menu, Application, type WindowRef } from "nsh/desktop";
import {
  booted, bootstrap, closedStack, focusedActiveTabId, reopenClosedTab, startAutoSleep, tabIdOf,
} from "./src/store";
import { commandBarOpen, commandPrivate, commandQuery, findBar, openCommandBar } from "./src/ui";
import {
  BrowserWindow, closeActiveOrSleep, fillPasswordFocused, focusAddressBarActive, focusedTabIncognito, focusedTabKey, webCommand, zoomFocusedTab,
} from "./src/browser-window";
import { handleQuitRequest, requestWindowClose } from "./src/closeflow";
import { selectedTabIds, selectionAnchor } from "./src/uistate";
import { ensureMainBrowserWindow, noteBrowserWindowFocused, reconcileTabOwners } from "./src/windows";

const MAIN_WINDOW_ID = "main";

// the main window's ref, captured when it opens: close arbitration vetoes
// the close button (closeOnPress false) and closes imperatively on approval
let mainWindowRef: WindowRef | null = null;

function App() {
  // application menu: the macOS menu bar, whose shortcuts work app-wide.
  // reactive — the reopen item dims when there is nothing to reopen.
  effect(() => {
    Menu.setApplicationMenu([
      {
        label: "File",
        submenu: [
          { label: "New Tab", shortcut: "mod+t", onSelect: () => openCommandBar() },
          { label: "New Private Tab", shortcut: "mod+shift+n", onSelect: () => openCommandBar({ incognito: true }) },
          { type: "separator" },
          {
            label: "Reopen Closed Tab",
            shortcut: "mod+shift+t",
            disabled: closedStack().length === 0,
            onSelect: () => reopenClosedTab(MAIN_WINDOW_ID),
          },
          { type: "separator" },
          {
            label: "Close Tab",
            shortcut: "mod+w",
            disabled: !focusedTabKey(MAIN_WINDOW_ID),
            onSelect: () => closeActiveOrSleep(MAIN_WINDOW_ID),
          },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
          { type: "separator" },
          {
            label: "Find…",
            shortcut: "mod+f",
            disabled: !focusedTabKey(MAIN_WINDOW_ID),
            onSelect: () => {
              const key = focusedTabKey(MAIN_WINDOW_ID);
              const id = key ? tabIdOf(key) : null;
              if (id) findBar.set({ tabId: id, open: true });
            },
          },
          { type: "separator" },
          {
            label: "Fill Password",
            shortcut: "mod+shift+p",
            disabled: !focusedTabKey(MAIN_WINDOW_ID) || focusedTabIncognito(MAIN_WINDOW_ID),
            onSelect: () => fillPasswordFocused(MAIN_WINDOW_ID),
          },
        ],
      },
      {
        label: "View",
        submenu: [
          { label: "Back", shortcut: "mod+[", disabled: !focusedTabKey(MAIN_WINDOW_ID), onSelect: () => webCommand(MAIN_WINDOW_ID, "back") },
          { label: "Forward", shortcut: "mod+]", disabled: !focusedTabKey(MAIN_WINDOW_ID), onSelect: () => webCommand(MAIN_WINDOW_ID, "forward") },
          { type: "separator" },
          { label: "Reload", shortcut: "mod+r", disabled: !focusedTabKey(MAIN_WINDOW_ID), onSelect: () => webCommand(MAIN_WINDOW_ID, "reload") },
          { type: "separator" },
          { label: "Zoom In", shortcut: "mod+plus", disabled: !focusedTabKey(MAIN_WINDOW_ID), onSelect: () => zoomFocusedTab(MAIN_WINDOW_ID, "in") },
          { label: "Zoom Out", shortcut: "mod+minus", disabled: !focusedTabKey(MAIN_WINDOW_ID), onSelect: () => zoomFocusedTab(MAIN_WINDOW_ID, "out") },
          { label: "Reset Zoom", shortcut: "mod+0", disabled: !focusedTabKey(MAIN_WINDOW_ID), onSelect: () => zoomFocusedTab(MAIN_WINDOW_ID, "reset") },
          { type: "separator" },
          { label: "Focus Address Bar", shortcut: "mod+l", disabled: !focusedActiveTabId(MAIN_WINDOW_ID), onSelect: () => focusAddressBarActive(MAIN_WINDOW_ID) },
        ],
      },
      {
        label: "Window",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          { type: "separator" },
          { role: "toggleFullScreen" },
        ],
      },
    ]);
  });

  // application quit interception: batch-probe every awake live document
  // before the quit proceeds. repeated quit requests coalesce inside closeflow.
  effect(() => {
    return Application.on("quitRequest", () => {
      handleQuitRequest(
        () => Application.quit(),
        () => Application.cancelQuitRequest(),
      );
    });
  });

  // ownership is a registry-wide invariant spanning every browser window model.
  effect(() => {
    if (!booted()) return;
    reconcileTabOwners();
  });

  return (
    <Window
      id="main"
      title="kumiko"
      defaultSize={{ width: 1680, height: 1050 }}
      titleBar={{ style: "hidden" }}
      closeOnPress={false}
      onClosePress={() => requestWindowClose(() => mainWindowRef?.close())}
      ref={(ref) => {
        mainWindowRef = ref;
      }}
      onFocusChange={(event) => { if (event.focused) noteBrowserWindowFocused(MAIN_WINDOW_ID); }}
    >
      <BrowserWindow windowId={MAIN_WINDOW_ID} />
    </Window>
  );
}

ensureMainBrowserWindow({
  selectedTabIds,
  selectionAnchor,
  commandPaletteOpen: commandBarOpen,
  commandPaletteQuery: commandQuery,
  commandPalettePrivate: commandPrivate,
});

bootstrap().then(() => {
  startAutoSleep();
});

mount(() => <App />);
