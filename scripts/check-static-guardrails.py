#!/usr/bin/env python3
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
EXCLUDED = {".git", ".nsh", ".fallow", "node_modules", "target"}
SOURCE_SUFFIXES = {".ts", ".tsx", ".rs", ".js", ".jsx", ".mjs", ".cjs"}

FORBIDDEN_MARKERS = [
    "@ts-ignore",
    "@ts-expect-error",
    "eslint-disable",
    "fallow-ignore",
    "#[allow(clippy",
]

violations = []


def source_files():
    for path in ROOT.rglob("*"):
        if not path.is_file() or path.suffix not in SOURCE_SUFFIXES:
            continue
        if any(part in EXCLUDED for part in path.relative_to(ROOT).parts):
            continue
        yield path


for path in source_files():
    rel = path.relative_to(ROOT)
    text = path.read_text(encoding="utf-8", errors="replace")
    for marker in FORBIDDEN_MARKERS:
        for line_number, line in enumerate(text.splitlines(), 1):
            if marker in line:
                violations.append(f"{rel}:{line_number}: forbidden suppression marker {marker!r}")

    if rel.parts[0] == "src" and path.suffix in {".ts", ".tsx"}:
        for line_number, line in enumerate(text.splitlines(), 1):
            if "as any" in line:
                violations.append(f"{rel}:{line_number}: production app code must not use `as any`; type the boundary instead")
        if "fs/promises" in text and re.search(
            r"\b(writeFile|appendFile|mkdir|rename|rm|unlink)\s*\(", text
        ):
            violations.append(
                f"{rel}: app code must not write persistent data through capability-sandboxed fs/promises; use the native module boundary"
            )
        if re.search(r"\.\s*toString\(\)\s*\}\s*\)\s*\(window\)", text):
            violations.append(
                f"{rel}: injected installers must use serializedInstallerSource so coverage instrumentation cannot reach the page"
            )

if violations:
    print("static guardrails failed:", file=sys.stderr)
    for violation in violations:
        print(f"  {violation}", file=sys.stderr)
    sys.exit(1)

print("static guardrails pass")
