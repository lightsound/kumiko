# Verification

> Canonical operational memory. Preserve the exact commands, evidence scope, and harness constraints unless new measured evidence updates them.

- `scripts/verify.sh quick` — preferred fast lane: static guardrails, `nsh check`, and a failing fallow diff audit.
- `scripts/verify.sh test` / `scripts/verify.sh coverage` — headless suite with JUnit or LCOV artifacts under `.nsh/verification/`.
- `scripts/verify.sh ci` — the exact CI lane; `scripts/verify.sh map` prints the feature/entry-point map.
- `nsh check` — TypeScript and Rust checks.
- `nsh build` — bundle the app.
- `nsh test` — run the headless NSH test suite.
- `cargo test --manifest-path ext/kumiko-native/Cargo.toml` — run the native Rust unit suite; `scripts/verify.sh ci` includes it because `nsh test` does not execute Rust `#[test]` functions. The same lane enforces `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings`; the clippy baseline is zero, so do not add `#[allow(...)]` to silence new warnings.
- `nsh test --target macos ...` — run against a real macOS window. Use this for window chrome such as the traffic-light controls; the headless runner does not render them.
- `./kumiko-webview.tls-test.sh` — run the real macOS webview harness with its throwaway self-signed TLS server and file fixture; running the harness without it fails at the TLS probe.
- `./kumiko-multiwindow-real.test.sh` — run the serialized real macOS multi-window/popup matrix with its loopback fixture on port 18081; focus-independent multiwindow tests run in background mode before the focus-dependent foreground file.
- `./kumiko-webextension.test.sh` — run the real macOS WKWebExtension milestone harness with its loopback fixture server and test-only `KUMIKO_WEBEXTENSION_TEST_FIXTURE` export. It runs two independent app processes against one throwaway extension-state root (install handoff, then restart verification).
- The three real macOS harness wrappers share the atomic lock in `scripts/real-harness-lock.sh`; a concurrent invocation exits immediately instead of corrupting the fixtures.

- `bunx fallow audit --base HEAD` — audit the working diff with a failing exit status. Do not use `--brief` as a gate: fallow documents that brief mode always exits 0. `.fallowrc.jsonc` discovers `*.test.ts`, `*.test.tsx` and `*.harness.tsx` support entries by glob, so new standalone tests are audited automatically; only a new non-test fixture driver shape needs a new `supportEntry` pattern.
