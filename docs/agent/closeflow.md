# Closeflow and `beforeunload`

> Canonical feature-status memory. This is best-effort close protection only; preserve every non-claim exactly unless new measured evidence updates them.

- `beforeunload` confirmation: **best-effort close protection** (never claim full/standard support). User-initiated tab close, Close Other/Unselected, window close and application quit asynchronously probe live documents by dispatching a synthetic cancelable `BeforeUnloadEvent` in the documented client content world (`evaluateJavaScript:inFrame:inContentWorld:completionHandler:`); protected pages get generic browser-owned Stay/Leave chrome. Exact limitations, all structural:
  - the event is untrusted and page-detectable; pages can evade or abuse it, and there is no standards-compliant unload pipeline afterward (final teardown is still unmount-based and runs no unload handlers);
  - the probe is side-effectful: handlers execute synchronously during it, so dialogs are auto-completed and navigation/popup/download actions are cancelled by the native close guard while a probe owns the document;
  - cross-origin frames cannot be inspected (they are counted, never treated as cancellation); recursion is depth-capped;
  - timeout (500 ms), malformed results and native errors all fail open toward close;
  - confirmation is generic browser chrome only; page `returnValue` text is never displayed or propagated;
  - sleep, auto-sleep and favorite conversion remain destructive and unprompted by design: they must never produce modal UI or let pages block resource management;
  - page-initiated popup `window.close()` cannot be vetoed (WebKit has already partially closed the page at `webViewDidClose`); popup red-button close is protected natively, but application quit closes popup windows without consulting them (AppKit does not send `windowShouldClose:` on quit);
  - nothing about probes or answers is persisted; incognito tabs get identical in-memory protection.
