// History-opening behavior shared by the palette and the History panel.
import { history } from "./history";
import { activateTab, createTab, tabs } from "./store";
import type { WindowId } from "./windows";

// Prefer an awake tab already showing the URL; otherwise create a tab in the
// invoking window's active space, matching the command palette's established behavior.
export function openHistoryEntryById(entryId: string, windowId: WindowId) {
  const entry = history().find((x) => x.id === entryId);
  if (!entry) return;
  const existing = Object.values(tabs()).find((t) => t.url === entry.url && !t.sleeping);
  if (existing) activateTab(existing.id, windowId);
  else createTab(entry.url, {}, windowId);
}
