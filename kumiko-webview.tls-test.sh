#!/bin/sh
# Run a command with a throwaway self-signed TLS server on 127.0.0.1:18443.
# The server and certificate are always removed when the command exits.
set -eu

PORT=18443
TMPDIR_TLS=$(mktemp -d /tmp/kumiko-webview-tls.XXXXXX)
FILE_FIXTURE=/tmp/kumiko-webview-file-test.html
FILE_FIXTURE_CREATED=0
SERVER_PID=""
PROBE_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ -n "$PROBE_PID" ] && kill -0 "$PROBE_PID" 2>/dev/null; then
    kill "$PROBE_PID" 2>/dev/null || true
    wait "$PROBE_PID" 2>/dev/null || true
  fi
  rm -rf "$TMPDIR_TLS"
  if [ "$FILE_FIXTURE_CREATED" = 1 ]; then
    rm -f "$FILE_FIXTURE"
  fi
}
trap cleanup EXIT INT TERM


if [ -e "$FILE_FIXTURE" ]; then
  echo "refusing to replace existing $FILE_FIXTURE" >&2
  exit 1
fi
FILE_FIXTURE_CREATED=1
cat >"$FILE_FIXTURE" <<'EOF'
<!doctype html><html><head><meta charset="utf-8"><title>kumiko file fixture</title></head><body>kumiko local file fixture</body></html>
EOF

cat >"$TMPDIR_TLS/probe_server.py" <<'PYPROBE'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import base64
import json
import threading
import time
import urllib.parse

PORT = 18080
requests = []
lock = threading.Lock()
png = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)

probe_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko content blocking probe</title></head><body><script>
(function () {
  const mode = new URLSearchParams(location.search).get('mode') || 'first';
  const encodedMode = encodeURIComponent(mode);
  const tracker = 'http://localhost:18080';
  const state = { mode, done: false, controlEvent: 'pending', blockedEvent: 'pending', downloadedEvent: 'pending' };
  window.blockingProbe = state;
  function loadImage(url, key) {
    return new Promise((resolve) => {
      const image = new Image();
      image.onload = () => { state[key] = 'load'; resolve(); };
      image.onerror = () => { state[key] = 'error'; resolve(); };
      image.src = url;
    });
  }
  Promise.all([
    loadImage(tracker + '/control.png?mode=' + encodedMode, 'controlEvent'),
    loadImage(tracker + '/kumiko-content-blocking-selftest/v1/pixel.png?mode=' + encodedMode, 'blockedEvent'),
    loadImage(tracker + '/kumiko-downloaded-rules-selftest/v1/pixel.png?mode=' + encodedMode, 'downloadedEvent')
  ]).then(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const entries = await (await fetch('/log?mode=' + encodedMode, { cache: 'no-store' })).json();
    const forMode = entries.filter((entry) => entry.includes('mode=' + mode));
    window.blockingProbe = Object.assign({}, state, {
      done: true,
      entries: forMode,
      controlSeen: forMode.some((entry) => entry.includes('/control.png')),
      blockedSeen: forMode.some((entry) => entry.includes('/kumiko-content-blocking-selftest/v1/pixel.png')),
      downloadedSeen: forMode.some((entry) => entry.includes('/kumiko-downloaded-rules-selftest/v1/pixel.png'))
    });
  }).catch((error) => {
    window.blockingProbe = Object.assign({}, state, { done: true, probeError: String(error), entries: [], controlSeen: false, blockedSeen: false });
  });
}());
</script></body></html>"""

notification_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko notification probe</title></head><body>notification probe</body></html>"""

# The downloadable-rules fixture. The canary rule exercises the converter's
# domain-anchor, port, path, separator, image-type and third-party handling
# end to end; the cosmetic and important lines exist so the conversion has a
# non-empty skipped taxonomy. The third-party option mirrors the production
# false-positive posture: first-party loads of the same URL must survive.
filter_list = b"""[Adblock Plus 1.1]
! kumiko harness fixture
||localhost:18080/kumiko-downloaded-rules-selftest/v1/pixel.png^$image,third-party
##.ad-banner
||example.invalid^$important
"""

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def send_bytes(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        with lock:
            requests.append(self.path)
            snapshot = list(requests)
        path = urllib.parse.urlsplit(self.path).path
        if path == "/probe":
            self.send_bytes(200, probe_html, "text/html; charset=utf-8")
        elif path == "/notification":
            self.send_bytes(200, notification_html, "text/html; charset=utf-8")
        elif path == "/log":
            self.send_bytes(200, json.dumps(snapshot).encode(), "application/json")
        elif path == "/easyprivacy-test.txt":
            self.send_bytes(200, filter_list, "text/plain; charset=utf-8")
        elif path in ("/control.png", "/kumiko-content-blocking-selftest/v1/pixel.png", "/kumiko-downloaded-rules-selftest/v1/pixel.png"):
            self.send_bytes(200, png, "image/png")
        elif path == "/slow-download":
            chunk = b"x" * 65536
            chunks = 200
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", "attachment; filename=slow-download.bin")
            self.send_header("Content-Length", str(len(chunk) * chunks))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                for _ in range(chunks):
                    self.wfile.write(chunk)
                    self.wfile.flush()
                    time.sleep(0.1)
            except (BrokenPipeError, ConnectionResetError):
                pass
        else:
            self.send_bytes(404, b"not found", "text/plain")

ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
PYPROBE

python3 "$TMPDIR_TLS/probe_server.py" >"$TMPDIR_TLS/probe-server.log" 2>&1 &
PROBE_PID=$!

probe_ready=0
i=0
while [ "$i" -lt 50 ]; do
  if ! kill -0 "$PROBE_PID" 2>/dev/null; then
    echo "content-blocking probe server exited during startup:" >&2
    cat "$TMPDIR_TLS/probe-server.log" >&2
    exit 1
  fi
  if nc -z 127.0.0.1 18080 >/dev/null 2>&1; then
    probe_ready=1
    break
  fi
  i=$((i + 1))
  sleep 0.1
done

if [ "$probe_ready" -ne 1 ]; then
  echo "content-blocking probe server did not listen on 127.0.0.1:18080" >&2
  cat "$TMPDIR_TLS/probe-server.log" >&2
  exit 1
fi

openssl req -x509 -newkey rsa:2048 \
  -keyout "$TMPDIR_TLS/key.pem" \
  -out "$TMPDIR_TLS/cert.pem" \
  -days 1 -nodes \
  -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
  >/dev/null 2>&1

openssl s_server -accept "$PORT" \
  -cert "$TMPDIR_TLS/cert.pem" \
  -key "$TMPDIR_TLS/key.pem" \
  -www >"$TMPDIR_TLS/server.log" 2>&1 &
SERVER_PID=$!

ready=0
i=0
while [ "$i" -lt 50 ]; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "TLS test server exited during startup:" >&2
    cat "$TMPDIR_TLS/server.log" >&2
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
  echo "TLS test server did not listen on 127.0.0.1:$PORT" >&2
  cat "$TMPDIR_TLS/server.log" >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  set -- env KUMIKO_WEBVIEW_TEST_DIALOGS=1 KUMIKO_WEBVIEW_TEST_NOTIFICATION_DENY_ORIGINS=http://deny.localhost:18080,http://private.localhost:18080 nsh test --target macos kumiko-webview.test.tsx
fi

"$@"
