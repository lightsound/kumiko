import { test, expect } from "nsh/test";
import { clampPageZoom, nextPageZoom, pageZoomOf } from "./src/zoom";
import {
  aggregateMediaPlaying, sanitizeMediaStates, handleMediaMessage, mediaPlayingTabs,
  mutedTabs, toggleTabMuted, clearTabMedia, MEDIA_WATCHER_SCRIPT,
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

test("auto sleep pure logic exempts active, downloading and media-playing tabs", () => {
  const row = (id: string) => ({ id, kind: "normal", sleeping: false, lastActiveAt: 1 });
  const rows = [row("idle"), row("active"), row("download"), row("media")];
  const due = autoSleepDueIds(
    rows,
    new Set(["active"]),
    new Set(["download"]),
    new Set(["media"]),
    31 * 60 * 1000,
    30 * 60 * 1000,
  );
  expect(due).toEqual(["idle"]);
  expect(autoSleepExempt("media", new Set(), new Set(), new Set(["media"]))).toBe(true);
  expect(autoSleepExempt("idle", new Set(), new Set(), new Set())).toBe(false);
});

test("media watcher script installs event, observer and periodic detection", () => {
  expect(MEDIA_WATCHER_SCRIPT).toContain("'play', 'playing', 'pause', 'ended', 'emptied', 'abort'");
  expect(MEDIA_WATCHER_SCRIPT).toContain("new MutationObserver(soon)");
  expect(MEDIA_WATCHER_SCRIPT).toContain("setInterval(scan, 2000)");
  expect(MEDIA_WATCHER_SCRIPT).toContain("type: 'media'");
});
