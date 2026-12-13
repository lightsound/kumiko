// Headless integration test of the palette update action: the real App, the
// real palette and the real pipeline, with only the outermost edges stubbed —
// the network by NSH's stub responses, the native cache bridge in-memory,
// and `process.dataDir` (null in headless) replaced by a token path.
import { test, open, expect } from "nsh/test";
import { createHash } from "crypto";

const SAVE_KEY = "kumiko-state-v4";

const FIXTURE = `[Adblock Plus 1.1]
! palette fixture
||tracker.example^
@@||tracker.example/allowed^
##.cosmetic
`;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// In-memory stand-in for the native ContentBlocking cache bridge, honoring
// the same contract the Rust side implements: content-addressed sources,
// atomic metadata, activation-time sha256 verification.
function memoryNative() {
  const sources = new Map<string, string>();
  const rules = new Map<string, string>();
  let metadata: string | null = null;
  const calls: { activate: [string, string, string][]; writeMetadata: number } = {
    activate: [],
    writeMetadata: 0,
  };
  const functions = {
    "ContentBlocking.writeSource": (_dir: string, text: string) => {
      const digest = sha(text);
      sources.set(digest, text);
      return digest;
    },
    "ContentBlocking.convertFile": (_dir: string, sourceSha256: string) => {
      if (!sources.has(sourceSha256)) throw new Error("source unreadable");
      const fingerprint = `cv2.${sourceSha256}`;
      const json = JSON.stringify([
        { trigger: { "url-filter": "^[a-z][a-z0-9+.-]*://([^/]*\\.)?tracker\\.example", "resource-type": ["script", "image"], "load-type": ["third-party"] }, action: { type: "block" } },
        { trigger: { "url-filter": "tracker\\.example/allowed", "resource-type": ["script", "image"], "load-type": ["third-party"] }, action: { type: "ignore-previous-rules" } },
      ]);
      rules.set(fingerprint, json);
      return JSON.stringify({
        converter: "cv2",
        fingerprint,
        rulesPath: `/cache/rules/${fingerprint}.json`,
        rulesBytes: json.length,
        rulesSha256: sha(json),
        inputLines: 5,
        networkLines: 3,
        blockSourceRules: 1,
        exceptionSourceRules: 1,
        outputRules: 2,
        skipped: { cosmetic: 1 },
      });
    },
    "ContentBlocking.activate": (dir: string, fingerprint: string, rulesSha256: string) => {
      calls.activate.push([dir, fingerprint, rulesSha256]);
      const json = rules.get(fingerprint);
      if (json == null) throw new Error("rules file unreadable");
      if (sha(json) !== rulesSha256) throw new Error("rules file hash mismatch");
      return true;
    },
    "ContentBlocking.readMetadata": () => metadata,
    "ContentBlocking.writeMetadata": (_dir: string, json: string) => {
      calls.writeMetadata += 1;
      metadata = json;
    },
    "ContentBlocking.cleanup": () => {},
  };
  return { functions, calls, sources, rules, getMetadata: () => metadata, setMetadata: (m: string | null) => { metadata = m; } };
}

function baseStorage() {
  return {
    [SAVE_KEY]: JSON.stringify({
      tabs: {},
      spaces: [{ id: "s1", name: "Main", icon: "🏠", arrangement: null }],
      activeSpaceId: "s1",
      layout: null,
    }),
  };
}

test("the palette update action downloads, converts and activates rules honestly", async () => {
  const mem = memoryNative();
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: baseStorage(),
    network: {
      "https://easylist.to/easylist/easyprivacy.txt": {
        status: 200,
        headers: { "content-type": "text/plain", etag: '"v1"' },
        body: FIXTURE,
      },
    },
    modules: {
      process: { dataDir: "/cache" },
      "kumiko-native": mem.functions,
    },
  });
  await app.wait(1200);

  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Update Blocking Rules from EasyPrivacy")).toBe(true);
  await app.press("Update Blocking Rules from EasyPrivacy");
  await app.wait(1500);

  // The pipeline ran end to end: source stored content-addressed,
  // conversion produced the ruleset, activation happened before the
  // metadata commit.
  const digest = sha(FIXTURE);
  expect(mem.sources.has(digest)).toBe(true);
  expect(mem.rules.has(`cv2.${digest}`)).toBe(true);
  expect(mem.calls.activate.length).toBe(1);
  expect(mem.calls.activate[0]![0]).toBe("/cache/content-blocking");
  expect(mem.calls.activate[0]![1]).toBe(`cv2.${digest}`);
  const metadata = JSON.parse(mem.getMetadata()!);
  expect(metadata.outputRules).toBe(2);
  expect(metadata.skipped.cosmetic).toBe(1);
  expect(metadata.etag).toBe('"v1"');
  expect(metadata.sourceUrl).toBe("https://easylist.to/easylist/easyprivacy.txt");
  expect(metadata.attribution).toContain("EasyList");

  // The label is the honest status surface: it now names the active size.
  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Update Blocking Rules from EasyPrivacy (2 active)")).toBe(true);
}, 30000);

test("a failed update surfaces as a retry label and persists nothing", async () => {
  const mem = memoryNative();
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: baseStorage(),
    network: {
      "https://easylist.to/easylist/easyprivacy.txt": {
        error: "offline",
      },
    },
    modules: {
      process: { dataDir: "/cache" },
      "kumiko-native": mem.functions,
    },
  });
  await app.wait(1200);

  await app.keyboard.press("mod+t");
  await app.wait(500);
  await app.press("Update Blocking Rules from EasyPrivacy");
  await app.wait(1500);
  expect(mem.getMetadata()).toBe(null);
  expect(mem.calls.writeMetadata).toBe(0);

  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Retry Blocking Rules Update from EasyPrivacy (failed)")).toBe(true);
}, 30000);

test("startup activates a pre-populated cache without any network", async () => {
  const mem = memoryNative();
  // Populate the cache as a completed update would have left it, before the
  // app ever starts. No network responses exist in this test at all: every
  // fetch fails, so a successful activation proves the cache path is
  // network-free.
  const digest = sha(FIXTURE);
  mem.sources.set(digest, FIXTURE);
  const json = mem.functions["ContentBlocking.convertFile"]("/cache/content-blocking", digest) as string;
  const stats = JSON.parse(json);
  mem.setMetadata(JSON.stringify({
    format: 1,
    sourceUrl: "https://easylist.to/easylist/easyprivacy.txt",
    sourceSha256: digest,
    fingerprint: stats.fingerprint,
    rulesSha256: stats.rulesSha256,
    rulesBytes: stats.rulesBytes,
    fetchedAt: "2026-06-10T00:00:00.000Z",
    checkedAt: "2026-06-10T00:00:00.000Z",
    inputLines: 5,
    networkLines: 3,
    blockSourceRules: 1,
    exceptionSourceRules: 1,
    outputRules: 2,
    skipped: { cosmetic: 1 },
    license: "test",
    attribution: "test",
  }));
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: baseStorage(),
    network: {},
    modules: {
      process: { dataDir: "/cache" },
      "kumiko-native": mem.functions,
    },
  });
  await app.wait(1200);
  // Bootstrap's activation ran exactly once, against the cached fingerprint.
  expect(mem.calls.activate.length).toBe(1);
  expect(mem.calls.activate[0]![1]).toBe(`cv2.${digest}`);

  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Update Blocking Rules from EasyPrivacy (2 active)")).toBe(true);
}, 30000);
