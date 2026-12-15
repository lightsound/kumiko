// The Extensions tool panel: user-consented local packages only. Rows show
// the honest host-access summary, an enabled Switch, update and uninstall
// actions; errors are inline near the actions they came from. There is no
// store, network install, popup, action-button or options-page surface.
import { effect, View, Text, List } from "nsh";
import { Button, Switch } from "nsh/base";
import type { ExtensionRecord } from "kumiko-native";
import {
  displayName,
  extensionRecords,
  extensionsBusy,
  extensionsError,
  extensionsLoaded,
  hostAccessCopy,
  installExtensionFlow,
  refreshExtensions,
  setExtensionEnabled,
  uninstallExtensionFlow,
  unsupportedFeaturesCopy,
  updateExtensionFlow,
} from "../extensions";
import { compactTimestamp } from "./rowformat";

function recordMeta(record: ExtensionRecord): string {
  return [
    "v" + record.version,
    hostAccessCopy(record.requiredHostPatterns),
    record.updatedAt ? "updated " + compactTimestamp(record.updatedAt) : "",
  ].filter(Boolean).join(" · ");
}

function ExtensionRow(props: { record: ExtensionRecord }) {
  const record = () => props.record;
  const busy = () => extensionsBusy();
  const unsupported = () => unsupportedFeaturesCopy(record().unsupportedFeatures || []);
  return (
    <View class="w-full flex-col gap-1 px-2 py-1.5 rounded hover:bg-muted" testID={`extension-row-${record().id}`}>
      <View class="w-full flex-row items-center gap-2">
        <View class="flex-1 flex-col gap-0.5">
          <Text class="w-full text-sm text-foreground" style={{ numberOfLines: 1 }}>{displayName(record().name)}</Text>
          <Text class="w-full text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{recordMeta(record())}</Text>
        </View>
        <Switch
          checked={record().enabled}
          disabled={busy()}
          onChange={(e) => void setExtensionEnabled(record().id, e.checked)}
          accessibilityLabel={`${record().enabled ? "Disable" : "Enable"} ${displayName(record().name)}`}
          trackClass="w-8 h-5 rounded-full bg-muted checked:bg-accent transition-colors"
          thumbClass="size-4 rounded-full bg-white shadow translate-x-0.5 checked:translate-x-3.5 transition-transform"
        />
      </View>
      {!!record().loadError && (
        <Text class="w-full text-xs text-destructive" style={{ numberOfLines: 2 }}>{record().loadError}</Text>
      )}
      {!!unsupported() && (
        <Text class="w-full text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>Not supported, inert: {unsupported()}</Text>
      )}
      <View class="w-full flex-row items-center gap-2">
        <Button
          class="px-2 py-0.5 rounded hover:bg-accent disabled:opacity-50"
          disabled={busy()}
          onPress={() => void updateExtensionFlow(record().id)}
          accessibilityLabel={`Update or reinstall ${displayName(record().name)}`}
        >
          <Text class="text-xs text-foreground">Update…</Text>
        </Button>
        <Button
          class="px-2 py-0.5 rounded hover:bg-accent disabled:opacity-50"
          disabled={busy()}
          onPress={() => void uninstallExtensionFlow(record().id)}
          accessibilityLabel={`Uninstall ${displayName(record().name)}`}
        >
          <Text class="text-xs text-destructive">Uninstall…</Text>
        </Button>
      </View>
    </View>
  );
}

function EmptyExtensions() {
  return (
    <View class="items-center gap-2 px-4 py-8">
      <Text class="text-sm text-muted-foreground">No extensions installed</Text>
      <Button
        class="px-2 py-1 rounded bg-muted hover:bg-accent"
        onPress={() => void installExtensionFlow()}
        accessibilityLabel="Install an extension from a local folder or zip"
      >
        <Text class="text-xs text-foreground">Install Extension…</Text>
      </Button>
    </View>
  );
}

export function ExtensionsPanel() {
  // One refresh per panel mount. The effect body reads no signals, so it
  // runs once; the async refresh's own signal writes are not tracked here.
  effect(() => {
    void refreshExtensions();
  });
  return (
    <View class="flex-1 flex-col bg-background" testID="extensions-panel">
      <View class="flex-col border-b border-border">
        <View class="flex-row items-center gap-2 px-2 py-2">
          <Text class="flex-1 text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
            Local packages only — every install asks first
          </Text>
          <Button
            class="px-2 py-1 rounded hover:bg-muted disabled:opacity-50"
            disabled={extensionsBusy()}
            onPress={() => void installExtensionFlow()}
            accessibilityLabel="Install Extension"
          >
            <Text class="text-xs text-foreground">{extensionsBusy() ? "Working…" : "Install Extension…"}</Text>
          </Button>
        </View>
        {!!extensionsError() && (
          <Text class="px-2 pb-2 text-xs text-destructive" style={{ numberOfLines: 3 }} testID="extensions-error">{extensionsError()}</Text>
        )}
      </View>
      {!extensionsLoaded() && !extensionsError() ? (
        <View class="flex-1 items-center px-4 py-8">
          <Text class="text-sm text-muted-foreground">Loading…</Text>
        </View>
      ) : (
        <List
          class="flex-1"
          each={extensionRecords()}
          keyExtractor={(record) => record.id}
          estimatedItemSize={72}
          contentClass="gap-0.5 px-1 py-1"
          empty={<EmptyExtensions />}
        >
          {(record) => <ExtensionRow record={record()} />}
        </List>
      )}
    </View>
  );
}
