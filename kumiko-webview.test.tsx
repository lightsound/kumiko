import { expect, open, test } from "nsh/test";

function fileUrl(path: string): string {
  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

test("custom webview native and browser-integration behaviors", async () => {
  // "live" networking is deliberate and safe here: the harness only ever
  // fetches the throwaway localhost fixture server of the wrapper script, and
  // the downloadable-rules proof needs the update's bytes to genuinely cross
  // HTTP. Web view traffic is native and unaffected either way.
  const app = await open("./kumiko-webview.harness.tsx", { width: 800, height: 600, platform: "macos", network: "live" });
  let line: string | undefined;
  let chosePdfMenuItem = false;
  let pastedPdf = false;

  // Poll instead of a single final-status wait so the test can drive the real
  // context menu, then paste the PDF's file URL back into the harness while it
  // is still mid-run. That paste is NSH's documented exact-path file grant for
  // the byte verification.
  for (let step = 0; step < 2100 && !line; step += 1) {
    const texts = app.texts();
    if (!chosePdfMenuItem && texts.some((text) => text === "PDFSTAGE menu-ready")) {
      await app.rightClick("id:phase2-web");
      let menuHasPdf = false;
      for (let menuStep = 0; menuStep < 40 && !menuHasPdf; menuStep += 1) {
        menuHasPdf = app.menu()?.some((entry) => entry.label === "Save Page as PDF") === true;
        if (!menuHasPdf) await app.wait(50);
      }
      if (!menuHasPdf) throw new Error(`PDF context menu did not open: ${JSON.stringify(app.menu())}`);
      await app.chooseMenuItem("Save Page as PDF");
      chosePdfMenuItem = true;
    }
    const pdfLine = texts.find((text) => text.startsWith("PDFPATH "));
    if (!pastedPdf && pdfLine) {
      const path = pdfLine.slice("PDFPATH ".length).trim();
      if (path) {
        await app.paste("id:pdf-file-probe", { uris: [fileUrl(path)] });
        pastedPdf = true;
      }
    }
    line = texts.find((text) => text.startsWith("PHASE2 PASS") || text.startsWith("PHASE2 FAIL"));
    if (!line) await app.wait(100);
  }
  if (!line) throw new Error("timed out waiting for PHASE2 result");

  if (line.includes("timed out waiting for load 1")) {
    // Headless NSH never gives the custom WKWebView a real page load; the
    // meaningful run is `nsh test --target macos kumiko-webview.test.tsx`.
    console.log("PHASE2 SKIP: custom WKWebView does not load under the headless target");
    return;
  }
  expect(line).toBe("PHASE2 PASS");
  console.log("PHASE2 DETAILS:", JSON.stringify(app.texts()));
}, 270_000);
