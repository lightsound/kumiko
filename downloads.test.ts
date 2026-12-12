import { test, expect } from "nsh/test";
import type { WebViewDownload } from "nsh";
import {
  handleTabDownload,
  clearTabDownloads,
  downloadingTabs,
  handlePdfSaved,
  handlePdfSaveFailed,
  pdfSavedNotification,
  pdfSaveFailedNotification,
} from "./src/downloads";

const dl = (id: string, state: WebViewDownload["state"], extra: Partial<WebViewDownload> = {}): WebViewDownload => ({
  state, id, url: "https://example.com/f.bin", filename: "f.bin", path: "/x/f.bin",
  source: "transfer", ...extra,
});

test("in-flight downloads mark their tab until every one ends", () => {
  downloadingTabs.set(new Set());
  handleTabDownload("t1", dl("d1", "started"));
  handleTabDownload("t1", dl("d2", "started"));
  handleTabDownload("t2", dl("d3", "started"));
  expect([...downloadingTabs()].sort()).toEqual(["t1", "t2"]);
  handleTabDownload("t1", dl("d1", "finished", { bytes: 10 }));
  expect(downloadingTabs().has("t1")).toBe(true); // d2 still runs
  handleTabDownload("t1", dl("d2", "cancelled"));
  expect(downloadingTabs().has("t1")).toBe(false);
  expect(downloadingTabs().has("t2")).toBe(true);
  handleTabDownload("t2", dl("d3", "failed", { message: "boom" }));
  expect(downloadingTabs().size).toBe(0);
});

test("clearTabDownloads drops a gone panel's downloads", () => {
  downloadingTabs.set(new Set());
  handleTabDownload("t1", dl("d1", "started"));
  handleTabDownload("t2", dl("d2", "started"));
  clearTabDownloads("t1");
  expect([...downloadingTabs()]).toEqual(["t2"]);
  // a late terminal event for the cleared download changes nothing
  handleTabDownload("t1", dl("d1", "finished"));
  expect([...downloadingTabs()]).toEqual(["t2"]);
});

test("a terminal event without a started changes nothing", () => {
  downloadingTabs.set(new Set());
  handleTabDownload("t9", dl("d9", "finished"));
  expect(downloadingTabs().size).toBe(0);
});

test("PDF save notifications are terminal events, not in-flight downloads", () => {
  downloadingTabs.set(new Set());
  expect(pdfSavedNotification({ id: "p1", filename: "Example.pdf", bytes: 2048 })).toEqual({
    title: "PDF saved",
    body: "Example.pdf (2.0 KB)",
  });
  expect(pdfSaveFailedNotification({ id: "p2", filename: "Example.pdf", message: "no data" })).toEqual({
    title: "PDF save failed",
    body: "Example.pdf — no data",
  });
  handlePdfSaved({ id: "p1", filename: "Example.pdf", bytes: 2048 });
  handlePdfSaveFailed({ id: "p2", filename: "Example.pdf", message: "no data" });
  expect(downloadingTabs().size).toBe(0);
});
