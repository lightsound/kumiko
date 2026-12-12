// runtime download bookkeeping: which tabs have downloads in flight (auto
// sleep reads it) and the notification a finished or failed download raises.
// never persisted — a restart starts empty and each live webview reports its
// own events again.
import { signal, Notifications } from "nsh";
import type { WebViewDownload } from "nsh";

// download id -> owning tab id, for downloads still running
const running = new Map<string, string>();
export const downloadingTabs = signal<ReadonlySet<string>>(new Set());

function syncDownloading() {
  const s = new Set<string>();
  for (const tabId of running.values()) s.add(tabId);
  downloadingTabs.set(s);
}

// the panel's webview went away: any download it had in flight is gone with it
export function clearTabDownloads(tabId: string) {
  let changed = false;
  for (const [id, owner] of running) {
    if (owner === tabId) {
      running.delete(id);
      changed = true;
    }
  }
  if (changed) syncDownloading();
}

// permission is resolved once, on the first download that ends; a refusal or
// a platform without notifications just stays silent
let permissionChecked = false;
async function ensurePermission() {
  if (permissionChecked) return;
  permissionChecked = true;
  try {
    if ((await Notifications.permission()) === "default") await Notifications.requestPermission();
  } catch {}
}

function formatSize(bytes?: number): string {
  if (typeof bytes !== "number" || !isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return ` (${bytes} B)`;
  const units = ["KB", "MB", "GB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return ` (${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]})`;
}

async function notify(id: string, title: string, body: string) {
  try {
    await ensurePermission();
    await Notifications.show({ id: `download:${id}`, title, body, silent: true });
  } catch {}
}

// one onDownload event from a tab's webview: keeps the running set exact and
// raises the desktop notification when the download lands or fails
export function handleTabDownload(tabId: string, e: WebViewDownload) {
  if (e.state === "started") {
    if (!running.has(e.id)) {
      running.set(e.id, tabId);
      syncDownloading();
    }
    return;
  }
  if (running.delete(e.id)) syncDownloading();
  if (e.state === "finished") {
    void notify(e.id, "Download complete", `${e.filename || "file"}${formatSize(e.bytes)}`);
  } else if (e.state === "failed") {
    const why = e.message ? ` — ${e.message}` : "";
    void notify(e.id, "Download failed", `${e.filename || "file"}${why}`);
  }
}
