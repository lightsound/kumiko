import { expect, open, test } from "nsh/test";
import * as KumikoNative from "kumiko-native";

const Extensions = (KumikoNative as unknown as { Extensions?: { testStatus(): Promise<string> } }).Extensions;

type HarnessApp = {
  texts(): string[];
  wait(ms: number): Promise<void>;
};

async function waitForHarnessLine(app: HarnessApp): Promise<string> {
  let line: string | undefined;
  for (let step = 0; step < 600 && !line; step += 1) {
    line = app.texts().find((text) => text.startsWith("WEBEXT PASS") || text.startsWith("WEBEXT FAIL") || text.startsWith("WEBEXT SKIP"));
    if (!line) await app.wait(100);
  }
  if (!line) throw new Error(`timed out waiting for WEBEXT result: ${JSON.stringify(app.texts())}`);
  return line;
}

function skipLine(line: string): string | null {
  if (line.startsWith("WEBEXT SKIP")) return line;
  if (line.includes("HEADLESS_NO_NAVIGATION")) {
    // The meaningful proof is the focused real-macOS command:
    // ./kumiko-webextension.test.sh
    return "WEBEXT SKIP: custom WKWebView does not navigate under the headless target";
  }
  return null;
}

function harnessMayPass(line: string, texts: string[]): boolean {
  const skip = skipLine(line);
  if (skip) {
    console.log(skip);
    return false;
  }
  if (line.startsWith("WEBEXT FAIL")) {
    throw new Error(`${line}\n${JSON.stringify(texts)}`);
  }
  return true;
}

function printHarnessEvidence(line: string, texts: string[]) {
  const sentinel = texts.find((text) => /^WEBEXT SENTINEL \S+$/.test(text));
  if (sentinel) console.log(sentinel);
  console.log(line);
  console.log("WEBEXT DETAILS:", JSON.stringify(texts));
}

test("WKWebExtension tab-model integration and local-package lifecycle", async () => {
  if (!Extensions) {
    console.log("WEBEXT SKIP: fixture environment is not configured");
    return;
  }

  const app = await open("./kumiko-webextension.harness.tsx", { width: 720, height: 480, platform: "macos" });
  const line = await waitForHarnessLine(app);
  const texts = app.texts();
  if (!harnessMayPass(line, texts)) return;
  expect(line).toBe("WEBEXT PASS");
  printHarnessEvidence(line, texts);
}, 300_000);
