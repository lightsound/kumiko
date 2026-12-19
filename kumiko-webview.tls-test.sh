#!/bin/sh
# Run a command with a throwaway self-signed TLS server on 127.0.0.1:18443.
# The server and certificate are always removed when the command exits.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$ROOT/scripts/real-harness-lock.sh"
kumiko_real_harness_lock_acquire

# Harness-only owner-auth seam: native debug builds still run the real public
# LAContext.canEvaluatePolicy(deviceOwnerAuthentication) preflight, then skip
# only the interactive evaluatePolicy prompt and continue on its success path.
# Release builds ignore this variable. This is evidence of the post-policy
# fill pipeline, not evidence that a user completed Touch ID.
export KUMIKO_VAULT_TEST_OWNER_AUTH_ACCEPT=1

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
  kumiko_real_harness_lock_release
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

# The thumbnail probe fixture: a solid warm top half over a solid cool bottom
# half. Flat color compresses to a few kilobytes of JPEG, so the captured
# data URL is small enough to hand back into the page for a canvas pixel
# decode, and the two distant hues give dominant-channel assertions that
# compression artifacts cannot flip.
thumb_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko thumbnail probe fixture</title><style>
html,body{margin:0;padding:0;width:100%;height:100%}
#thumb-top{height:50%;background:#e03030}
#thumb-bottom{height:50%;background:#2040d8}
</style></head><body><div id="thumb-top"></div><div id="thumb-bottom"></div></body></html>"""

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
vault_login_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko vault login fixture</title></head><body>
<form id="login" method="post" action="/vault-submit">
  <input id="username" name="username" autocomplete="username">
  <input id="password" name="password" type="password" autocomplete="current-password">
  <button id="submit" type="submit">Sign in</button>
</form>
<script>window.vaultFixtureReady = true;</script>
</body></html>"""

vault_heuristic_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko vault heuristic fixture</title></head><body>
<form id="login" method="post" action="/vault-submit">
  <input id="identity" name="email" type="email" placeholder="Email">
  <input id="password" name="password" type="password">
  <input id="submit" type="submit" value="Sign in">
</form>
<script>window.vaultFixtureReady = true;</script>
</body></html>"""

vault_iframe_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko vault iframe host fixture</title></head><body>
<iframe id="login-frame" src="http://iframe.localhost:18080/vault-frame" style="width:300px;height:100px"></iframe>
<script>window.vaultFixtureReady = true;</script>
</body></html>"""

# The frame both has a prefilled login form (a capture vector if the shim ever
# enters frames) and deliberately posts a vault-shaped forgery. Native must use
# frameInfo.isMainFrame, so neither vector can produce a prompt or a write.
vault_frame_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko vault iframe fixture</title></head><body>
<form id="login" method="post" action="/vault-submit">
  <input name="username" autocomplete="username" value="kumiko-fixture-iframe-user-do-not-use">
  <input name="password" type="password" autocomplete="current-password" value="KUMIKO-FIXTURE-IFRAME-NOT-A-REAL-PASSWORD">
  <button type="submit">Sign in</button>
</form>
<script>
(function () {
  try { document.getElementById('login').requestSubmit(); } catch (error) {}
  var tries = 0;
  function post() {
    var direct = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.nsh;
    var payload = JSON.stringify({
      type: 'kumiko:vaultSubmit',
      username: 'kumiko-fixture-iframe-user-do-not-use',
      password: 'KUMIKO-FIXTURE-IFRAME-NOT-A-REAL-PASSWORD',
      origin: 'https://kumiko-forged-fixture.invalid'
    });
    if (direct) {
      direct.postMessage(payload);
      window.vaultFramePosted = true;
    } else if (window.nsh && window.nsh.postMessage) {
      window.nsh.postMessage(payload);
      window.vaultFramePosted = true;
    } else if (++tries < 100) {
      setTimeout(post, 50);
    }
  }
  post();
}());
</script>
</body></html>"""

vault_submit_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko vault submit target</title></head><body>vault submit complete</body></html>"""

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
        elif path == "/thumb":
            self.send_bytes(200, thumb_html, "text/html; charset=utf-8")
        elif path == "/vault-login":
            self.send_bytes(200, vault_login_html, "text/html; charset=utf-8")
        elif path == "/vault-heuristic":
            self.send_bytes(200, vault_heuristic_html, "text/html; charset=utf-8")
        elif path == "/vault-iframe":
            self.send_bytes(200, vault_iframe_html, "text/html; charset=utf-8")
        elif path == "/vault-frame":
            self.send_bytes(200, vault_frame_html, "text/html; charset=utf-8")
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

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            # The body is discarded immediately by design: fixture passwords
            # must not enter server logs, request snapshots, or test output.
            self.rfile.read(length)
        path = urllib.parse.urlsplit(self.path).path
        if path == "/vault-submit":
            self.send_bytes(200, vault_submit_html, "text/html; charset=utf-8")
        else:
            self.send_bytes(404, b"not found", "text/plain")

ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
PYPROBE

openssl req -x509 -newkey rsa:2048 \
  -keyout "$TMPDIR_TLS/key.pem" \
  -out "$TMPDIR_TLS/cert.pem" \
  -days 1 -nodes \
  -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
  >/dev/null 2>&1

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

cat >"$TMPDIR_TLS/tls_server.py" <<'PYTLS'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ssl
import sys
import time
import urllib.parse

vault_login_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko vault TLS login fixture</title></head><body>
<form id="login" method="post" action="/vault-submit">
  <input id="username" name="username" autocomplete="username">
  <input id="password" name="password" type="password" autocomplete="current-password">
  <button id="submit" type="submit">Sign in</button>
</form>
<script>window.vaultFixtureReady = true;</script>
</body></html>"""
ordinary_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko TLS fixture</title></head><body>kumiko TLS fixture</body></html>"""
submit_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>kumiko TLS vault submit target</title></head><body>vault submit complete</body></html>"""

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def send_bytes(self, status, body):
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/vault-hanging":
            time.sleep(8)
            self.send_bytes(200, ordinary_html)
        elif path == "/vault-login":
            self.send_bytes(200, vault_login_html)
        else:
            self.send_bytes(200, ordinary_html)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        if urllib.parse.urlsplit(self.path).path == "/vault-submit":
            self.send_bytes(200, submit_html)
        else:
            self.send_bytes(404, b"not found")

context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(sys.argv[1], sys.argv[2])
server = ThreadingHTTPServer(("127.0.0.1", 18443), Handler)
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
PYTLS

python3 "$TMPDIR_TLS/tls_server.py" "$TMPDIR_TLS/cert.pem" "$TMPDIR_TLS/key.pem" >"$TMPDIR_TLS/server.log" 2>&1 &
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
