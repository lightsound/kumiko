// The persistent History tool panel: searchable newest-first visit rows and
// destructive log operations behind confirmation.
import { signal, View, Text, Scroll, Clipboard } from "nsh";
import { Button } from "nsh/base";
import { Menu } from "nsh/desktop";
import { clearHistory, deleteHistoryEntry, history, type HistoryEntry } from "../history";
import { openHistoryEntryById } from "../historyactions";
import { compactTimestamp, hostOf } from "./rowformat";
import { confirmDestructiveAction, EmptyManagementList, filterManagementRows, ManagementSearchHeader } from "./management";
import type { BrowserWindowModel } from "../windows";

async function confirmClearHistory() {
  await confirmDestructiveAction({
    title: "Clear History?",
    description: "This removes every saved visit from kumiko on this device. Open tabs are not closed.",
    confirmLabel: "Clear History",
  }, clearHistory);
}

function HistoryRow(props: { entry: HistoryEntry; window: BrowserWindowModel }) {
  const entry = () => props.entry;
  const title = () => entry().title || entry().url;
  const meta = () => [hostOf(entry().url), compactTimestamp(entry().visitedAt)].filter(Boolean).join(" · ");
  const openMenu = (e: any) => {
    const current = entry();
    Menu.popup([
      { label: "Open", onSelect: () => openHistoryEntryById(current.id, props.window.id) },
      { label: "Copy URL", onSelect: () => void Clipboard.writeText(current.url) },
      { type: "separator" },
      { label: "Delete Entry", destructive: true, onSelect: () => deleteHistoryEntry(current.id) },
      { label: "Clear History…", destructive: true, onSelect: () => void confirmClearHistory() },
    ], e?.pagePosition);
  };
  return (
    <View onContextMenu={openMenu} testID={`history-row-${entry().id}`}>
      <Button
        class="w-full flex-col items-start gap-0.5 px-2 py-1.5 rounded hover:bg-muted"
        onPress={() => openHistoryEntryById(entry().id, props.window.id)}
        accessibilityLabel={`Open ${title()}`}
      >
        <Text class="w-full text-sm text-foreground" style={{ numberOfLines: 1 }}>{title()}</Text>
        <Text class="w-full text-xs text-muted-foreground" style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}>{meta()}</Text>
      </Button>
    </View>
  );
}


export function HistoryPanel(props: { window: BrowserWindowModel }) {
  const query = signal("");
  const filtered = () => filterManagementRows(history(), query(), (entry) => [entry.title, entry.url, hostOf(entry.url)]);
  return (
    <View class="flex-1 flex-col bg-background" testID="history-panel">
      <ManagementSearchHeader
        placeholder="Search history"
        query={query()}
        setQuery={(value) => query.set(value)}
        clearLabel="Clear"
        clearDisabled={history().length === 0}
        onClear={() => void confirmClearHistory()}
      />
      <Scroll class="flex-1">
        <View class="gap-0.5 px-1 py-1">
          <Each of={filtered()} key={(entry) => entry.id}>
            {(entry) => <HistoryRow entry={entry()} window={props.window} />}
          </Each>
          {filtered().length === 0 && <EmptyManagementList window={props.window} query={query().trim()} emptyMessage="No history yet" noMatchMessage="No matching history" onClearQuery={() => query.set("")} />}
        </View>
      </Scroll>
    </View>
  );
}
