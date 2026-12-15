#!/bin/sh
# Run the focused real-macOS WKWebExtension harness twice as independent app
# processes against one throwaway extension-state root: phase 1 proves the
# single-process lifecycle and leaves a fresh install behind; phase 2 verifies
# process-restart persistence without any lifecycle call.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$ROOT/scripts/real-harness-lock.sh"
kumiko_real_harness_lock_acquire

PORT=18081
TMPDIR_WEBEXT=$(mktemp -d /tmp/kumiko-webextension.XXXXXX)
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  # installed package slots are deliberately read-only sealed; unseal the
  # throwaway tree before removal or the cleanup itself fails noisily
  chmod -R u+w "$TMPDIR_WEBEXT" 2>/dev/null || true
  rm -rf "$TMPDIR_WEBEXT"
  kumiko_real_harness_lock_release
}
trap cleanup EXIT INT TERM

cat >"$TMPDIR_WEBEXT/server.py" <<'PYSERVER'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.parse
import time

PORT = 18081
pages = {
    "/extension": ("PAGE", "extension fixture probe"),
    "/extension/a": ("ALPHA", "extension fixture probe A"),
    "/extension/b": ("BETA", "extension fixture probe B"),
    "/extension/b2": ("BETA-TWO", "extension fixture probe B two"),
    "/extension/c": ("GAMMA", "extension fixture probe C"),
    "/second/a": ("SECOND-A", "second extension fixture probe A"),
    "/second/b": ("SECOND-B", "second extension fixture probe B"),
    "/second/c": ("SECOND-C", "second extension fixture probe C"),
    "/second/d": ("SECOND-D", "second extension fixture probe D"),
    "/mutation/target": ("MUTATION-TARGET", "extension mutation navigation target"),
}

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path in pages:
            # b2 stays in loading long enough for WebKit/service-worker event
            # delivery to expose the loading transition instead of coalescing
            # an instant loopback navigation into only its completion event.
            if path == "/extension/b2":
                time.sleep(0.35)
            title, label = pages[path]
            body = f"""<!doctype html><html><head><meta charset="utf-8"><title>{title}</title></head><body>{label}</body></html>""".encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
        else:
            body = b"not found"
            self.send_response(404)
            self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
PYSERVER

python3 "$TMPDIR_WEBEXT/server.py" >"$TMPDIR_WEBEXT/server.log" 2>&1 &
SERVER_PID=$!

ready=0
i=0
while [ "$i" -lt 50 ]; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "webextension fixture server exited during startup:" >&2
    cat "$TMPDIR_WEBEXT/server.log" >&2
    exit 1
  fi
  if nc -z 127.0.0.1 "$PORT" >/dev/null 2>&1; then
    ready=1
    break
  fi
  i=$((i + 1))
  sleep 0.1
done

if [ "$ready" -ne 1 ]; then
  echo "webextension fixture server did not listen on 127.0.0.1:$PORT" >&2
  cat "$TMPDIR_WEBEXT/server.log" >&2
  exit 1
fi

export KUMIKO_WEBEXTENSION_TEST_FIXTURE="$ROOT/ext/kumiko-native/test-fixtures/webextension-mv3"
# The install phase installs/updates/uninstalls the second fixture through the
# production store code, then reinstalls v1 as the restart handoff. The
# isolated test root keeps that off the real profile and lets the harness
# prove on-disk package slot evidence across two independent app processes.
export KUMIKO_WEBEXTENSION_TEST_STATE_DIR="$TMPDIR_WEBEXT/extension-state"
mkdir -p "$KUMIKO_WEBEXTENSION_TEST_STATE_DIR"
cd "$ROOT"

run_phase() {
  phase=$1
  sentinel=$2
  log=$3
  set +e
  if [ "$phase" = "install" ]; then
    KUMIKO_WEBEXTENSION_RESTART_PHASE="$phase" \
      nsh test --target macos kumiko-webextension.test.tsx >"$log" 2>&1
  else
    KUMIKO_WEBEXTENSION_RESTART_PHASE="$phase" \
      KUMIKO_WEBEXTENSION_RESTART_SENTINEL="$sentinel" \
      nsh test --target macos kumiko-webextension.test.tsx >"$log" 2>&1
  fi
  result=$?
  set -e
  cat "$log"
  return "$result"
}

extract_sentinel() {
  python3 - "$1" <<'PYPARSE'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
match = re.search(r"^WEBEXT SENTINEL (restart-[a-z0-9-]+)$", text, re.MULTILINE)
if not match:
    print("missing WEBEXT SENTINEL line in phase-1 output", file=sys.stderr)
    sys.exit(1)
print(match.group(1))
PYPARSE
}

record_id_from_store() {
  python3 - "$KUMIKO_WEBEXTENSION_TEST_STATE_DIR" <<'PYRECORD'
import json
import re
import sys
from pathlib import Path

root = Path(sys.argv[1]) / "Extensions"
metadata = json.loads((root / "extensions.json").read_text(encoding="utf-8"))
records = metadata.get("extensions")
if not isinstance(records, list) or len(records) != 1:
    raise SystemExit(f"extensions.json does not carry exactly one record: {records!r}")
record_id = records[0].get("id", "")
if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", record_id):
    raise SystemExit(f"extensions.json record id is not a lowercase UUID: {record_id!r}")
print(record_id)
PYRECORD
}

check_store_tree() {
  python3 - "$KUMIKO_WEBEXTENSION_TEST_STATE_DIR" "$1" "$2" <<'PYCHECK'
import json
import os
import stat
import sys
from pathlib import Path

state = Path(sys.argv[1])
phase = sys.argv[2]
record_id = sys.argv[3]
root = state / "Extensions"
controller = root / "controller.json"
if not controller.is_file():
    raise SystemExit(f"{phase}: controller.json is missing")
controller_metadata = json.loads(controller.read_text(encoding="utf-8"))
if controller_metadata.get("version") != 1 or not controller_metadata.get("identifier"):
    raise SystemExit(f"{phase}: controller.json has invalid metadata: {controller_metadata!r}")
metadata = json.loads((root / "extensions.json").read_text(encoding="utf-8"))
records = metadata.get("extensions", [])
if len(records) != 1 or records[0].get("id") != record_id:
    raise SystemExit(f"{phase}: extensions.json record mismatch for {record_id}: {records!r}")
slot = root / "packages" / record_id / "slot-1"
manifest = slot / "manifest.json"
if not manifest.is_file():
    raise SystemExit(f"{phase}: packages/{record_id}/slot-1/manifest.json is missing")
writable = []
for directory, dirnames, filenames in os.walk(slot):
    for name in dirnames + filenames:
        candidate = Path(directory) / name
        if stat.S_IMODE(candidate.stat().st_mode) & 0o222:
            writable.append(str(candidate))
if stat.S_IMODE(slot.stat().st_mode) & 0o222:
    writable.append(str(slot))
if writable:
    raise SystemExit(f"{phase}: package tree is not read-only sealed: {writable!r}")
staging = root / "staging"
staging_entries = len(list(staging.iterdir())) if staging.is_dir() else -1
if phase == "phase2" and staging_entries != 0:
    raise SystemExit(f"phase2: startup sweep left {staging_entries} staging entries")
print(
    "WEBEXT STORE "
    + phase
    + f": controllerJson=yes recordId={record_id} slot1Manifest=yes treeReadOnly=yes stagingEntries={staging_entries}"
)
PYCHECK
}

PHASE1_LOG="$TMPDIR_WEBEXT/phase1.log"
PHASE2_LOG="$TMPDIR_WEBEXT/phase2.log"

if ! run_phase install "" "$PHASE1_LOG"; then
  echo "WEBEXT FAIL: phase 1 (install process) failed" >&2
  exit 1
fi
SENTINEL=$(extract_sentinel "$PHASE1_LOG")
RECORD_ID_PHASE1=$(record_id_from_store)
check_store_tree phase1 "$RECORD_ID_PHASE1"
cp "$KUMIKO_WEBEXTENSION_TEST_STATE_DIR/Extensions/controller.json" "$TMPDIR_WEBEXT/controller.phase1.json"
printf 'WEBEXT PHASE1 sentinel=%s recordId=%s\n' "$SENTINEL" "$RECORD_ID_PHASE1"

if ! run_phase verify "$SENTINEL" "$PHASE2_LOG"; then
  echo "WEBEXT FAIL: phase 2 (restart verification process) failed" >&2
  exit 1
fi
RECORD_ID_PHASE2=$(record_id_from_store)
check_store_tree phase2 "$RECORD_ID_PHASE2"
cp "$KUMIKO_WEBEXTENSION_TEST_STATE_DIR/Extensions/controller.json" "$TMPDIR_WEBEXT/controller.phase2.json"
if [ "$RECORD_ID_PHASE1" != "$RECORD_ID_PHASE2" ]; then
  echo "WEBEXT FAIL: extensions.json record id changed across processes: $RECORD_ID_PHASE1 vs $RECORD_ID_PHASE2" >&2
  exit 1
fi
if ! cmp -s "$TMPDIR_WEBEXT/controller.phase1.json" "$TMPDIR_WEBEXT/controller.phase2.json"; then
  echo "WEBEXT FAIL: controller.json bytes differ across processes" >&2
  exit 1
fi
printf 'WEBEXT RESTART controllerByteIdentical=yes recordIdIdentical=yes recordId=%s sentinel=%s\n' "$RECORD_ID_PHASE2" "$SENTINEL"
echo "WEBEXT PASS"
