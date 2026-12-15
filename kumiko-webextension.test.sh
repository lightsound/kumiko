#!/bin/sh
# Run the focused real-macOS WKWebExtension milestone-1 harness with a
# throwaway loopback fixture server and the test-only fixture path exported.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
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
# The lifecycle phase installs/updates/uninstalls the second fixture through
# the production store code; the isolated test root keeps that off the real
# profile and lets the harness prove on-disk package slot evidence.
export KUMIKO_WEBEXTENSION_TEST_STATE_DIR="$TMPDIR_WEBEXT/extension-state"
mkdir -p "$KUMIKO_WEBEXTENSION_TEST_STATE_DIR"
cd "$ROOT"
nsh test --target macos kumiko-webextension.test.tsx
