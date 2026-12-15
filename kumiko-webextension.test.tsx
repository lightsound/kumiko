import { expect, open, test } from "nsh/test";
import * as KumikoNative from "kumiko-native";

const Extensions = (KumikoNative as unknown as { Extensions?: { testStatus(): Promise<string> } }).Extensions;

test("WKWebExtension tab-model integration and local-package lifecycle", async () => {
  if (!Extensions) {
    console.log("WEBEXT SKIP: fixture environment is not configured");
    return;
  }

  const app = await open("./kumiko-webextension.harness.tsx", { width: 720, height: 480, platform: "macos" });
  let line: string | undefined;
  for (let step = 0; step < 600 && !line; step += 1) {
    line = app.texts().find((text) => text.startsWith("WEBEXT PASS") || text.startsWith("WEBEXT FAIL") || text.startsWith("WEBEXT SKIP"));
    if (!line) await app.wait(100);
  }
  if (!line) throw new Error(`timed out waiting for WEBEXT result: ${JSON.stringify(app.texts())}`);

  if (line.startsWith("WEBEXT SKIP")) {
    // fixture environment absent (plain headless suite, production builds)
    console.log(line);
    return;
  }
  if (line.includes("HEADLESS_NO_NAVIGATION")) {
    // The meaningful proof is the focused real-macOS command:
    // ./kumiko-webextension.test.sh
    console.log("WEBEXT SKIP: custom WKWebView does not navigate under the headless target");
    return;
  }
  if (line.startsWith("WEBEXT FAIL")) {
    throw new Error(`${line}\n${JSON.stringify(app.texts())}`);
  }
  expect(line).toBe("WEBEXT PASS");
  console.log("WEBEXT DETAILS:", JSON.stringify(app.texts()));
}, 150_000);
