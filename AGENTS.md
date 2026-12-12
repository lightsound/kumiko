# kumiko agent notes

## Verification

- `nsh check` — TypeScript and Rust checks.
- `nsh build` — bundle the app.
- `nsh test` — run the headless NSH test suite.
- `nsh test --target macos ...` — run against a real macOS window. Use this for window chrome such as the traffic-light controls; the headless runner does not render them.
- `./kumiko-webview.tls-test.sh` — run the real macOS webview harness with its throwaway self-signed TLS server and file fixture; running the harness without it fails at the TLS probe.
- `bunx fallow audit --base HEAD --brief` — audit the working diff. NSH entries are declared manually in `.fallowrc.jsonc`; new standalone test files need a `supportEntry` there.

## Feature status

- `beforeunload` confirmation: unavailable. No documented public API exists in any shipping WebKit SDK (only an unmerged WebKit PR), so the native delegate implementation was removed rather than kept as inert code. Kumiko tab close is unmount-based and structurally cannot run unload handshakes; a close-flow redesign would still be required even if the API ships.

## Native API exceptions

- `WKWebView` `drawsBackground`: deliberate documented exception to the documented-only standard, matching official NSH upstream behavior in `nsh-platform-macos/src/native.rs` and long-stable since macOS 10.12. KVC is not selector-based and current WebKit exposes the implementation as private `_drawsBackground` rather than public selectors, so `respondsToSelector` cannot guard it. Kumiko probes that private property's presence before both KVC writes (component creation and prewarm) and skips transparency if WebKit removes it; the residual risk that the property remains but KVC lookup semantics change is documented/accepted rather than hidden. Future audits should not re-flag this as an undocumented finding without new evidence.
