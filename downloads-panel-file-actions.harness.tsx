// Minimal Downloads panel host for file-action integration tests. Tests fake
// `openPath` and `revealPath` at the module boundary, so this fixture never
// reaches Finder or the platform file-manager stage.
import { mount } from "nsh";
import { downloadRecords } from "./src/downloads";
import { DownloadsPanel } from "./src/panels/downloads";
import { createBrowserWindowModel } from "./src/windows";

downloadRecords.set([
  {
    id: "d1",
    kind: "download",
    url: "https://example.com/file-one.txt",
    filename: "file-one.txt",
    path: "/probe-downloads/file-one.txt",
    state: "finished",
    bytes: 2048,
    startedAt: 100,
    finishedAt: 200,
    tabId: "",
    incognito: false,
  },
]);

const browserWindow = createBrowserWindowModel("probe");
mount(() => <DownloadsPanel window={browserWindow} />);
