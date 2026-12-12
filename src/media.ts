// runtime media bookkeeping: which tabs report playing audio/video elements
// and which the user muted. never persisted — a restart starts empty and each
// live webview reports its own page again.
import { signal } from "nsh";

const statesByTab = new Map<string, Record<string, boolean>>();
export const mediaPlayingTabs = signal<ReadonlySet<string>>(new Set());
export const mutedTabs = signal<ReadonlySet<string>>(new Set());

export function aggregateMediaPlaying(states: Record<string, boolean>): boolean {
  for (const playing of Object.values(states)) if (playing) return true;
  return false;
}

export function sanitizeMediaStates(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [id, playing] of Object.entries(value as Record<string, unknown>)) {
    if (typeof playing === "boolean") out[id] = playing;
  }
  return out;
}

function syncMediaPlaying() {
  const s = new Set<string>();
  for (const [tabId, states] of statesByTab) {
    if (aggregateMediaPlaying(states)) s.add(tabId);
  }
  mediaPlayingTabs.set(s);
}

// one media snapshot from a tab's page. unknown payloads are ignored without
// dropping the last good state
export function handleMediaMessage(tabId: string, m: any): boolean {
  if (m?.type !== "media") return false;
  if (!m.states || typeof m.states !== "object" || Array.isArray(m.states)) return true;
  const states = sanitizeMediaStates(m.states);
  if (Object.keys(states).length) statesByTab.set(tabId, states);
  else statesByTab.delete(tabId);
  syncMediaPlaying();
  return true;
}

export function clearTabMediaPlayback(tabId: string) {
  if (!statesByTab.delete(tabId)) return;
  syncMediaPlaying();
}

function setTabMuted(tabId: string, muted: boolean) {
  const s = new Set(mutedTabs());
  if (muted) s.add(tabId);
  else s.delete(tabId);
  mutedTabs.set(s);
}

export function clearTabMedia(tabId: string) {
  clearTabMediaPlayback(tabId);
  setTabMuted(tabId, false);
}

function muteMediaScript(muted: boolean): string {
  return `(function(){document.querySelectorAll('audio,video').forEach(function(el){el.muted=${muted ? "true" : "false"};});})();`;
}

export function applyTabMute(web: { injectJavaScript(script: string): void } | null | undefined, muted: boolean) {
  if (!web) return;
  try { web.injectJavaScript(muteMediaScript(muted)); } catch {}
}

export function toggleTabMuted(tabId: string, web: { injectJavaScript(script: string): void } | null | undefined): boolean {
  const muted = !mutedTabs().has(tabId);
  setTabMuted(tabId, muted);
  applyTabMute(web, muted);
  return muted;
}

// the in-page watcher reports a snapshot of every media element it can see,
// keyed by a page-local id, only when that snapshot changes. capture listeners
// catch elements already present, the observer and slow scan catch later DOM
// and src changes that events miss
export const MEDIA_WATCHER_SCRIPT = `
(function(){
  if (window.__kumikoMedia) return;
  window.__kumikoMedia = true;
  var ids = new WeakMap();
  var nextId = 1;
  var last = '';
  var timer = null;
  function idOf(el) {
    var id = ids.get(el);
    if (!id) {
      id = 'm' + nextId++;
      ids.set(el, id);
    }
    return id;
  }
  function scan() {
    if (!document || !document.querySelectorAll) return;
    var states = {};
    var els = document.querySelectorAll('audio,video');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      states[idOf(el)] = !el.paused && !el.ended;
    }
    var keys = Object.keys(states).sort();
    var ordered = {};
    for (var j = 0; j < keys.length; j++) ordered[keys[j]] = states[keys[j]];
    var snap = JSON.stringify(ordered);
    if (snap === last) return;
    try {
      window.nsh.postMessage(JSON.stringify({ type: 'media', states: ordered }));
      last = snap;
    } catch (e) {}
  }
  function soon() {
    if (timer) return;
    timer = setTimeout(function() {
      timer = null;
      scan();
    }, 0);
  }
  var events = ['play', 'playing', 'pause', 'ended', 'emptied', 'abort'];
  for (var k = 0; k < events.length; k++) {
    document.addEventListener(events[k], function(e) {
      var t = e.target;
      if (t && (t.tagName === 'AUDIO' || t.tagName === 'VIDEO')) soon();
    }, true);
  }
  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true });
  }
  setInterval(scan, 2000);
  scan();
})();
`;
