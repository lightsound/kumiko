import { expect, open, test } from "nsh/test";
import { mwShellLayout, mwStorageOf, mwTab, mwTwoLiveSeed } from "./multiwindow-test-fixtures";

const POPUP_MATRIX_STATUS_KEY = "kumiko-multiwindow-popup-matrix";
const POPUP_MATRIX_MODE_KEY = "kumiko-popup-matrix-mode";
const PORT = 18081;

function status(app: any): any {
  const raw = app.storage()[POPUP_MATRIX_STATUS_KEY];
  return raw ? JSON.parse(raw) : null;
}

async function waitPhase(app: any, phase: string, timeout = 15000) {
  try {
    await app.waitUntil(() => status(app)?.phase === phase, { timeout });
  } catch (error) {
    throw new Error(`waiting for ${phase} failed; current status=${JSON.stringify(status(app))}; cause=${error instanceof Error ? error.message : String(error)}`);
  }
}

async function openMatrix(mode: "focus" | "commands") {
  const seed = mwTwoLiveSeed(
    `http://p0.localhost:${PORT}/opener?page=main`,
    `http://p1.localhost:${PORT}/opener?page=second`,
    "mainTab",
    "secondTab",
  );
  // Retrying foreground focus evidence must not trip the production anti-popup
  // burst limit (three window.open attempts per opener per ten seconds). Each
  // retry therefore has its own fixture tab while remaining in the same owner
  // window; protected/owner-close rounds likewise use dedicated opener tabs.
  const addTabs = (baseId: string, host: string, windowIndex: number, owner: string, suffixes: string[]) => {
    const panels = [`tab:${baseId}`];
    for (const suffix of suffixes) {
      const id = `${baseId}${suffix}`;
      seed.tabs[id] = mwTab(id, `http://${host}.localhost:${PORT}/opener?page=${id}`, id, { order: Object.keys(seed.tabs).length + 1 });
      seed.tabOwners[id] = owner;
      panels.push(`tab:${id}`);
    }
    seed.windows[windowIndex].layout = mwShellLayout(panels, windowIndex === 0 ? 1 : 21);
  };
  if (mode === "focus") {
    addTabs("mainTab", "p0", 0, "main", ["Focus2", "Focus3", "Focus4"]);
    addTabs("secondTab", "p1", 1, "win2", ["Focus2", "Focus3", "Focus4", "Protected", "Owner"]);
  }
  return open("./window-popup-matrix.harness.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    network: "live",
    storage: {
      ...mwStorageOf(seed),
      [POPUP_MATRIX_MODE_KEY]: mode,
    },
  });
}

async function skipUnlessRealTarget(app: any): Promise<boolean> {
  let realTarget = false;
  try {
    const screenshot = await app.window("main").screenshot();
    realTarget = screenshot.length > 100;
  } catch {
    realTarget = false;
  }
  if (!realTarget) {
    console.log("window-popup-matrix: headless target, real-popup evidence skipped");
    return false;
  }
  return true;
}

async function waitFinal(app: any, timeout = 30000) {
  await app.waitUntil(() => ["pass", "fail"].includes(status(app)?.phase), { timeout });
  const final = status(app);
  if (final.phase !== "pass") {
    throw new Error(`popup matrix ${final.phase}: ${final.error ?? "no error"}; checks=${JSON.stringify(final.checks)}; focus=${JSON.stringify(final.focusLog)}; events=${JSON.stringify(final.events)}`);
  }
  expect(final.checks.filter((check: any) => !check.ok)).toEqual([]);
  return final;
}

test("foreground native popup focus and close protection are correct in production browser windows", async () => {
  const app = await openMatrix("focus");
  await app.waitUntil(() => app.windowIds().length === 2, { timeout: 10000 });
  if (!await skipUnlessRealTarget(app)) return;

  const final = await waitFinal(app, 45000);
  const openEvents = final.events.filter((event: any) => event.phase === "open");
  expect(openEvents.some((event: any) => event.ownerTabId === "mainTab")).toBe(true);
  expect(openEvents.some((event: any) => event.ownerTabId === "secondTab")).toBe(true);
  expect(final.checks.some((check: any) => check.name === "main native popup takes key focus")).toBe(true);
  expect(final.checks.some((check: any) => check.name === "win2 native popup takes key focus")).toBe(true);
  expect(final.checks.some((check: any) => check.name === "popup outlives its opener browser window")).toBe(true);
  const handoffs = final.events
    .filter((event: any) => event.phase === "focusrestore")
    .map((event: any) => ({
      id: event.id,
      ownerTabId: event.ownerTabId,
      restoreOpener: event.restoreOpener,
      openerVisible: event.openerVisible,
      openerKey: event.openerKey,
      appActive: event.appActive,
    }));
  console.log("window-popup-matrix foreground evidence checks", final.checks.length, "handoffs", JSON.stringify(handoffs), "focus", JSON.stringify(final.focusLog));
}, 70000);

test("popup exposure does not corrupt subsequent browser-window command routing", async () => {
  const app = await openMatrix("commands");
  await app.waitUntil(() => app.windowIds().length === 2, { timeout: 10000 });
  if (!await skipUnlessRealTarget(app)) return;

  await waitPhase(app, "await-close-main");
  await app.keyboard.press("mod+w");
  await waitPhase(app, "await-reopen-main");
  await app.keyboard.press("mod+shift+t");

  await waitPhase(app, "await-close-win2");
  await app.keyboard.press("mod+w");
  await waitPhase(app, "await-reopen-win2");
  await app.keyboard.press("mod+shift+t");

  const final = await waitFinal(app);
  const names = final.checks.map((check: any) => check.name);
  expect(names).toContain("main close-tab command hit the opener window");
  expect(names).toContain("main reopen command restored ownership there");
  expect(names).toContain("win2 close-tab command hit the opener window");
  expect(names).toContain("win2 reopen command restored ownership there");
  console.log("window-popup-matrix command-routing evidence checks", final.checks.length, "focus entries", final.focusLog.length);
}, 70000);
