# NSH/WebKit platform measurements

> Canonical platform memory for measured NSH and WebKit behavior. Probe empirically before replacing any of these facts with assumptions.

## Native API exceptions

- `WKWebView` `drawsBackground`: deliberate documented exception to the documented-only standard, matching official NSH upstream behavior in `nsh-platform-macos/src/native.rs` and long-stable since macOS 10.12. KVC is not selector-based and current WebKit exposes the implementation as private `_drawsBackground` rather than public selectors, so `respondsToSelector` cannot guard it. Kumiko probes that private property's presence before both KVC writes (component creation and prewarm) and skips transparency if WebKit removes it; the residual risk that the property remains but KVC lookup semantics change is documented/accepted rather than hidden. Future audits should not re-flag this as an undocumented finding without new evidence.

## NSH native component lifetime (measured)

- Removing a webview row from the UI tree is not a reliable synchronous native-component destruction boundary. JS/native ownership and asynchronous initialization can keep the component or its inner `WebState` alive after the row disappears, so `Drop` alone must not be used as the browser-tab close signal.
- Extension-facing close state therefore uses the imperative `browserClose` command from the store's committed close/sleep verbs before row removal; native `Drop`/`WebState::drop` remain backstops only.

## NSH filesystem capabilities (measured, not documented)

- `process.dataDir` is `null` in every headless NSH test context (direct test VM and opened app). The v0.10.0 probe measured `process.cacheDir` `null` in those same headless contexts. In the v0.10.0 `nsh test --target macos` probe, both were `null` in the direct test VM, while the opened app received fresh per-run directories; its `cacheDir` was `<dataDir>/cache/com.example.kumiko`. That macOS-target fact is a test-runner measurement only, not real-app or real-harness evidence.
- `fs/promises` writes are denied by the capability sandbox even inside the app's own data directory in a real macOS app context ("filesystem write of ... is not granted by capabilities.fs.write"); kumiko's `nsh.json` declares no capabilities. Read access is equally grant-based (the paste grant is what makes a picked file readable).
- Consequence: persistent app data that must be written cannot go through `fs/promises`. Native-module Rust code (`std::fs`) is unconstrained host-side app code and is where the content-blocking ruleset cache performs all filesystem operations. Do not reintroduce `fs/promises` writes for app data; probe empirically before assuming any capability.
- `nsh/test`'s `open()` `modules` option can stand in for native module members (`"kumiko-native": { "ContentBlocking.activate": fn }`) and for `process.dataDir` and `process.cacheDir` independently or together in a headless opened app, which is how headless tests exercise cache-dependent flows despite the above. In the v0.10.0 probe each process-directory fake was applied even though the runner logged the separate warnings ``nsh/test: `process` has no export `dataDir` for open's `modules` to fake`` and ``nsh/test: `process` has no export `cacheDir` for open's `modules` to fake``; those warnings did not mean the fakes were absent in that measurement.
