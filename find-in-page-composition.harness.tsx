// Headless host of the real ViewportPanel for the find-in-page composition
// tests. It seeds one tab, records the exact find operations the panel runs
// through the test seam, and renders them as one machine-readable text.
// The reopen button stands in for the app menu's mod+f, which a bare panel
// does not carry.
import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { tabs } from "./src/state";
import { createBrowserWindowModel } from "./src/windows";
import { ViewportPanel, findBar, setFindExecHookForTests } from "./src/panels/viewport";

tabs.set({
  t1: {
    id: "t1",
    url: "https://a.example",
    title: "Alpha",
    kind: "normal",
    spaceId: "s1",
    sleeping: false,
    scrollY: 0,
    lastActiveAt: 1,
    order: 1,
    favicon: "",
  },
});

const findExecOps = signal<string[]>([]);
setFindExecHookForTests((op) => findExecOps.set([...findExecOps(), op]));

const win = createBrowserWindowModel("probe");
findBar.set({ tabId: "t1", open: true });

mount(() => (
  <View class="flex-1 flex-col">
    <ViewportPanel tabId="t1" window={win} />
    <Button testID="harness-reopen-find" onPress={() => findBar.set({ tabId: "t1", open: true })}>
      <Text>reopen find</Text>
    </Button>
    <Text testID="find-exec-log">{"ops:" + findExecOps().join("\n")}</Text>
  </View>
));
