// Headless host of the real ViewportPanel for the thumbnail capture-scheduling
// tests, mirroring the find-in-page composition harness: real panel, real
// window model and layout, the capture test seam recording every request into
// one machine-readable text. What the panel renders is the headless fake
// webview; what is proven here is the debounce/activation/incognito
// scheduling of capture requests, never pixels.
import { mount, signal, Text, View } from "nsh";
import { Button, type DockAreaLayout } from "nsh/base";
import { tabs, type TabEntity } from "./src/state";
import { createBrowserWindowModel, registerBrowserWindow } from "./src/windows";
import { ViewportPanel } from "./src/panels/viewport";
import { setThumbnailCaptureHookForTests } from "./src/thumbnails";

const tabEntity = (id: string, url: string, extra: Record<string, unknown> = {}): TabEntity => ({
  id,
  url,
  title: id,
  kind: "normal",
  spaceId: "s1",
  sleeping: false,
  scrollY: 0,
  lastActiveAt: 1,
  order: 1,
  favicon: "",
  ...extra,
}) as TabEntity;

// three awake tabs in three single-tab groups: t1 in the focused first group
// (browser-active), t2 visible but in an unfocused group, inc1 the same for
// the incognito gate. the group ids are stable so the harness buttons can
// move focus between them.
tabs.set({
  t1: tabEntity("t1", "https://a.example"),
  t2: tabEntity("t2", "https://b.example", { order: 2 }),
  inc1: tabEntity("inc1", "https://inc.example", { order: 3, incognito: true }),
});

const win = registerBrowserWindow(createBrowserWindowModel("main"));
win.activeSpaceId.set("s1");
const harnessLayout: DockAreaLayout = {
  center: {
    type: "split",
    id: 1,
    axis: "horizontal",
    children: [
      { type: "tabs", id: 10, panels: ["tab:t1"], activeIndex: 0 },
      { type: "tabs", id: 11, panels: ["tab:t2"], activeIndex: 0 },
      { type: "tabs", id: 12, panels: ["tab:inc1"], activeIndex: 0 },
    ],
    sizes: [null, null, null],
  },
};
win.layout.set(harnessLayout);
win.focusedGroupId.set(10);

const captures = signal<string[]>([]);
setThumbnailCaptureHookForTests((tabId) => captures.set([...captures(), tabId]));

mount(() => (
  <View class="flex-1 flex-col">
    <View class="flex-1 flex-row">
      <View class="flex-1">
        <ViewportPanel tabId="t1" window={win} />
      </View>
      <View class="flex-1">
        <ViewportPanel tabId="t2" window={win} />
      </View>
      <View class="flex-1">
        <ViewportPanel tabId="inc1" window={win} />
      </View>
    </View>
    <View class="flex-row">
      <Button testID="focus-group-10" onPress={() => win.focusedGroupId.set(10)}>
        <Text>focus t1</Text>
      </Button>
      <Button testID="focus-group-11" onPress={() => win.focusedGroupId.set(11)}>
        <Text>focus t2</Text>
      </Button>
      <Button testID="focus-group-12" onPress={() => win.focusedGroupId.set(12)}>
        <Text>focus inc1</Text>
      </Button>
    </View>
    <Text testID="capture-log">{"caps:" + captures().join(",")}</Text>
  </View>
));
