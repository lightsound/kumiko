// History-opening behavior shared by the palette and the History panel.
import { history } from "./history";
import { activateTab, createTab, tabs } from "./store";

// Prefer an awake tab already showing the URL; otherwise create a tab in the
// active space, matching the command palette's established behavior.
export function openHistoryEntryById(entryId: string) {
  const entry = history().find((x) => x.id === entryId);
  if (!entry) return;
  const existing = Object.values(tabs()).find((t) => t.url === entry.url && !t.sleeping);
  if (existing) activateTab(existing.id, "main");
  else createTab(entry.url, {}, "main");
}
