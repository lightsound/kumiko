# kumiko agent notes

## Verification

- `nsh check` — TypeScript and Rust checks.
- `nsh build` — bundle the app.
- `nsh test` — run the headless NSH test suite.
- `nsh test --target macos ...` — run against a real macOS window. Use this for window chrome such as the traffic-light controls; the headless runner does not render them.
- `./kumiko-webview.tls-test.sh` — run the real macOS webview harness with its throwaway self-signed TLS server and file fixture; running the harness without it fails at the TLS probe.
- `./kumiko-webextension.test.sh` — run the real macOS WKWebExtension milestone harness with its loopback fixture server and test-only `KUMIKO_WEBEXTENSION_TEST_FIXTURE` export.
- WKWebExtension build-time exposure caveat: whether the test-only `Extensions` native module is visible to JS is fixed when the development host and its describe bindings are built. A host built without `KUMIKO_WEBEXTENSION_TEST_FIXTURE` keeps omitting the module even when the wrapper later exports it (the harness then prints `WEBEXT SKIP` and proves nothing); after any env-less build, rebuild once with the variable exported (for example `touch ext/kumiko-native/src/lib.rs` then run the wrapper) before trusting the harness. Production builds never set the variable, so the module, the fixture controller and all extension behavior are absent there.
- `bunx fallow audit --base HEAD --brief` — audit the working diff. NSH entries are declared manually in `.fallowrc.jsonc`; new standalone test files need a `supportEntry` there.
- `cd ext/kumiko-native && cargo test vault::tests::keychain_fixture_roundtrip -- --ignored` — optional live-login-keychain roundtrip for the password vault. It creates and deletes only the obviously fake `kumiko-fixture.invalid` fixture item; never print or inspect its value.

## Feature status

- `beforeunload` confirmation: **best-effort close protection** (never claim full/standard support). User-initiated tab close, Close Other/Unselected, window close and application quit asynchronously probe live documents by dispatching a synthetic cancelable `BeforeUnloadEvent` in the documented client content world (`evaluateJavaScript:inFrame:inContentWorld:completionHandler:`); protected pages get generic browser-owned Stay/Leave chrome. Exact limitations, all structural:
  - the event is untrusted and page-detectable; pages can evade or abuse it, and there is no standards-compliant unload pipeline afterward (final teardown is still unmount-based and runs no unload handlers);
  - the probe is side-effectful: handlers execute synchronously during it, so dialogs are auto-completed and navigation/popup/download actions are cancelled by the native close guard while a probe owns the document;
  - cross-origin frames cannot be inspected (they are counted, never treated as cancellation); recursion is depth-capped;
  - timeout (500 ms), malformed results and native errors all fail open toward close;
  - confirmation is generic browser chrome only; page `returnValue` text is never displayed or propagated;
  - sleep, auto-sleep and favorite conversion remain destructive and unprompted by design: they must never produce modal UI or let pages block resource management;
  - page-initiated popup `window.close()` cannot be vetoed (WebKit has already partially closed the page at `webViewDidClose`); popup red-button close is protected natively, but application quit closes popup windows without consulting them (AppKit does not send `windowShouldClose:` on quit);
  - nothing about probes or answers is persisted; incognito tabs get identical in-memory protection.

- Password-vault capture/save (M1+M2): **incomplete foundation, not a user-complete password manager**. Native code canonicalizes exact origins (lowercase/IDNA host, trailing root dot stripped, default port normalized, userinfo/path/query/fragment discarded), accepts HTTPS plus loopback-only HTTP for development, and stores one login-keychain internet-password item per exact `(origin, username)` in the versioned `kumiko-password-vault-v1` security-domain namespace. Capture is a static document-start main-frame JavaScript shim because the public macOS `willSubmitForm` API is empirically nonfunctional; save/update/never-save confirmation is native AppKit UI. The shim necessarily posts plaintext once from the page to native over the documented bridge, after which native consumes it locally into memory/keychain; secrets must never be forwarded into TypeScript, NSH Storage, logs, test output, or component events. Never-save is non-secret exact-origin metadata in `password-vault/never-save.json` under the app data directory. Fill is **not implemented**; vault management UI, same-site/subdomain matching, iframe capture, passkeys and incognito capture/fill/save are also absent. Incognito is intentionally inert. There is currently no vault lock; even if one is added it must be documented as app-level only, because local malware running as the user can read unlocked login-keychain items and current development signing cannot use data-protection-keychain/access-control items (`-34018`). Locally signed rebuilds can also change the code identity trusted for existing keychain items, so macOS may ask again after a rebuild unless development uses a stable signing identity. Do not overclaim cryptographic protection.

## Native API exceptions

- `WKWebView` `drawsBackground`: deliberate documented exception to the documented-only standard, matching official NSH upstream behavior in `nsh-platform-macos/src/native.rs` and long-stable since macOS 10.12. KVC is not selector-based and current WebKit exposes the implementation as private `_drawsBackground` rather than public selectors, so `respondsToSelector` cannot guard it. Kumiko probes that private property's presence before both KVC writes (component creation and prewarm) and skips transparency if WebKit removes it; the residual risk that the property remains but KVC lookup semantics change is documented/accepted rather than hidden. Future audits should not re-flag this as an undocumented finding without new evidence.

## NSH native component lifetime (measured)

- Removing a webview row from the UI tree is not a reliable synchronous native-component destruction boundary. JS/native ownership and asynchronous initialization can keep the component or its inner `WebState` alive after the row disappears, so `Drop` alone must not be used as the browser-tab close signal.
- Extension-facing close state therefore uses the imperative `browserClose` command from the store's committed close/sleep verbs before row removal; native `Drop`/`WebState::drop` remain backstops only.

## NSH filesystem capabilities (measured, not documented)

- `process.dataDir` is `null` in every NSH test context (headless and `--target macos`, direct test VM and opened app). In the macOS target runner it is a real per-run directory.
- `fs/promises` writes are denied by the capability sandbox even inside the app's own data directory in a real macOS app context ("filesystem write of ... is not granted by capabilities.fs.write"); kumiko's `nsh.json` declares no capabilities. Read access is equally grant-based (the paste grant is what makes a picked file readable).
- Consequence: persistent app data that must be written cannot go through `fs/promises`. Native-module Rust code (`std::fs`) is unconstrained host-side app code and is where the content-blocking ruleset cache performs all filesystem operations. Do not reintroduce `fs/promises` writes for app data; probe empirically before assuming any capability.
- `nsh/test`'s `open()` `modules` option can stand in for native module members (`"kumiko-native": { "ContentBlocking.activate": fn }`) and even `process.dataDir`, which is how headless tests exercise cache-dependent flows despite the above.
