# kumiko agent notes

## Verification

- `nsh check` — TypeScript and Rust checks.
- `nsh build` — bundle the app.
- `nsh test` — run the headless NSH test suite.
- `nsh test --target macos ...` — run against a real macOS window. Use this for window chrome such as the traffic-light controls; the headless runner does not render them.
- `bunx fallow audit --base HEAD --brief` — audit the working diff. NSH entries are declared manually in `.fallowrc.jsonc`; new standalone test files need a `supportEntry` there.
