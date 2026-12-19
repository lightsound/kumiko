import { test, expect } from "nsh/test";
import { clampPageZoom, nextPageZoom, pageZoomOf } from "./src/zoom";
import {
  aggregateMediaPlaying, sanitizeMediaStates, handleMediaMessage, mediaPlayingTabs,
  sanitizeMediaCapture, handleMediaCaptureEvent, mediaCaptureTabs,
  mutedTabs, toggleTabMuted, clearTabMedia, clearTabMediaCapture, MEDIA_WATCHER_SCRIPT,
} from "./src/media";
import { autoSleepDueIds, autoSleepExempt } from "./src/autosleep";

test("page zoom defaults, steps and clamps", () => {
  expect(pageZoomOf(undefined)).toBe(1);
  expect(pageZoomOf("bad")).toBe(1);
  expect(pageZoomOf(NaN)).toBe(1);
  expect(clampPageZoom(0.2)).toBe(0.5);
  expect(clampPageZoom(2.4)).toBe(2);
  expect(nextPageZoom(undefined, "in")).toBe(1.1);
  expect(nextPageZoom(1.1, "out")).toBe(1);
  expect(nextPageZoom(1.95, "in")).toBe(2);
  expect(nextPageZoom(0.55, "out")).toBe(0.5);
  expect(nextPageZoom(1.7, "reset")).toBe(1);
});

test("media state aggregation and sanitizing keep only boolean element states", () => {
  expect(aggregateMediaPlaying({})).toBe(false);
  expect(aggregateMediaPlaying({ a: false, b: false })).toBe(false);
  expect(aggregateMediaPlaying({ a: false, b: true })).toBe(true);
  expect(sanitizeMediaStates({ a: true, b: "yes", c: false })).toEqual({ a: true, c: false });
  expect(sanitizeMediaStates(null)).toEqual({});
  expect(sanitizeMediaStates([true])).toEqual({});
});

test("media snapshots aggregate into the tab's runtime playing state", () => {
  mediaPlayingTabs.set(new Set());
  clearTabMedia("zm-media");
  expect(handleMediaMessage("zm-media", { type: "other", states: { a: true } })).toBe(false);
  expect(handleMediaMessage("zm-media", { type: "media", states: { a: false, b: false } })).toBe(true);
  expect(mediaPlayingTabs().has("zm-media")).toBe(false);
  handleMediaMessage("zm-media", { type: "media", states: { a: false, b: true } });
  expect(mediaPlayingTabs().has("zm-media")).toBe(true);
  handleMediaMessage("zm-media", { type: "media" });
  expect(mediaPlayingTabs().has("zm-media")).toBe(true);
  handleMediaMessage("zm-media", { type: "media", states: {} });
  expect(mediaPlayingTabs().has("zm-media")).toBe(false);
  clearTabMedia("zm-media");
});

test("capture events require exact boolean device bits and preserve the last good state", () => {
  clearTabMedia("zm-capture");
  expect(sanitizeMediaCapture({ camera: true, microphone: false })).toEqual({ camera: true, microphone: false });
  for (const invalid of [
    null,
    [],
    {},
    { camera: 1, microphone: false },
    { camera: true, microphone: "yes" },
    { camera: true },
  ]) {
    expect(sanitizeMediaCapture(invalid)).toBe(null);
    expect(handleMediaCaptureEvent("zm-capture", invalid)).toBe(false);
  }

  expect(handleMediaCaptureEvent("zm-capture", { camera: true, microphone: false })).toBe(true);
  expect(mediaCaptureTabs().has("zm-capture")).toBe(true);
  expect(handleMediaCaptureEvent("zm-capture", { camera: 1, microphone: false })).toBe(false);
  expect(mediaCaptureTabs().has("zm-capture")).toBe(true);
  expect(handleMediaCaptureEvent("zm-capture", { camera: false, microphone: false })).toBe(true);
  expect(mediaCaptureTabs().has("zm-capture")).toBe(false);
  clearTabMedia("zm-capture");
});

test("capture runtime state clears through capture-only and full tab media teardown", () => {
  clearTabMedia("zm-capture-cleanup");
  expect(handleMediaCaptureEvent("zm-capture-cleanup", { camera: true, microphone: true })).toBe(true);
  expect(mediaCaptureTabs().has("zm-capture-cleanup")).toBe(true);
  clearTabMediaCapture("zm-capture-cleanup");
  expect(mediaCaptureTabs().has("zm-capture-cleanup")).toBe(false);

  expect(handleMediaCaptureEvent("zm-capture-cleanup", { camera: false, microphone: true })).toBe(true);
  expect(mediaCaptureTabs().has("zm-capture-cleanup")).toBe(true);
  clearTabMedia("zm-capture-cleanup");
  expect(mediaCaptureTabs().has("zm-capture-cleanup")).toBe(false);
});

test("tab mute toggles runtime state and injects the page media mute script", () => {
  mutedTabs.set(new Set());
  const scripts: string[] = [];
  const web = { injectJavaScript(script: string) { scripts.push(script); } };
  expect(toggleTabMuted("zm-mute", web)).toBe(true);
  expect(mutedTabs().has("zm-mute")).toBe(true);
  expect(scripts[0]).toContain("el.muted=true");
  expect(toggleTabMuted("zm-mute", web)).toBe(false);
  expect(mutedTabs().has("zm-mute")).toBe(false);
  expect(scripts[1]).toContain("el.muted=false");
  clearTabMedia("zm-mute");
});

test("auto sleep pure logic exempts active, downloading, media-playing and capture tabs", () => {
  const row = (id: string) => ({ id, kind: "normal", sleeping: false, lastActiveAt: 1 });
  const rows = [row("idle"), row("active"), row("download"), row("media"), row("capture")];
  const due = autoSleepDueIds(
    rows,
    new Set(["active"]),
    new Set(["download"]),
    new Set(["media"]),
    new Set(["capture"]),
    31 * 60 * 1000,
    30 * 60 * 1000,
  );
  expect(due).toEqual(["idle"]);
  expect(autoSleepExempt("media", new Set(), new Set(), new Set(["media"]), new Set())).toBe(true);
  expect(autoSleepExempt("capture", new Set(), new Set(), new Set(), new Set(["capture"]))).toBe(true);
  expect(autoSleepExempt("idle", new Set(), new Set(), new Set(), new Set())).toBe(false);
});

test("media watcher script installs event, observer and periodic detection", () => {
  expect(MEDIA_WATCHER_SCRIPT).toContain("'play', 'playing', 'pause', 'ended', 'emptied', 'abort'");
  expect(MEDIA_WATCHER_SCRIPT).toContain("new MutationObserver(soon)");
  expect(MEDIA_WATCHER_SCRIPT).toContain("setInterval(scan, 2000)");
  expect(MEDIA_WATCHER_SCRIPT).toContain("type: 'media'");
});
