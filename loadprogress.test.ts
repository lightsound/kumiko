import { expect, test } from "nsh/test";
import { clampLoadProgress, loadProgressPercent, loadProgressVisible } from "./src/loadprogress";

test("clampLoadProgress bounds native progress and rejects invalid values", () => {
  expect(clampLoadProgress(0)).toBe(0);
  expect(clampLoadProgress(0.42)).toBe(0.42);
  expect(clampLoadProgress(1)).toBe(1);
  expect(clampLoadProgress(-0.2)).toBe(0);
  expect(clampLoadProgress(1.2)).toBe(1);
  expect(clampLoadProgress(Number.NaN)).toBe(0);
  expect(clampLoadProgress(Number.POSITIVE_INFINITY)).toBe(0);
  expect(clampLoadProgress("0.5")).toBe(0);
});

test("load progress bar is proportional while loading and hidden when done", () => {
  expect(loadProgressPercent(true, 0.25)).toBe(25);
  expect(loadProgressPercent(true, 1)).toBe(100);
  expect(loadProgressPercent(false, 1)).toBe(0);
  expect(loadProgressVisible(true, 0.01)).toBe(true);
  expect(loadProgressVisible(true, 0)).toBe(false);
  expect(loadProgressVisible(false, 0.5)).toBe(false);
});
