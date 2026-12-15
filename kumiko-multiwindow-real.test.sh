#!/bin/sh
# Run the real-macOS multiwindow matrix with its loopback fixture server.
# The popup matrix and the memory/auto-sleep test run serially; fixture port
# 18081 is reserved for this throwaway server for the duration of the script.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$ROOT/scripts/real-harness-lock.sh"
kumiko_real_harness_lock_acquire

PORT=18081
TMPDIR_MW=$(mktemp -d /tmp/kumiko-multiwindow-real.XXXXXX)
SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$TMPDIR_MW"
  kumiko_real_harness_lock_release
}
trap cleanup EXIT INT TERM

if nc -z 127.0.0.1 "$PORT" >/dev/null 2>&1; then
  echo "waiting for multiwindow fixture port $PORT to become free" >&2
  i=0
  while [ "$i" -lt 100 ] && nc -z 127.0.0.1 "$PORT" >/dev/null 2>&1; do
    i=$((i + 1))
    sleep 0.1
  done
fi
if nc -z 127.0.0.1 "$PORT" >/dev/null 2>&1; then
  echo "multiwindow fixture port $PORT is still occupied" >&2
  exit 1
fi

cat >"$TMPDIR_MW/server.py" <<'PYEOF'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 18081

opener_html = b'''<!doctype html><html><head><meta charset="utf-8"><title>kumiko multiwindow opener</title></head><body>
<h1>multiwindow popup opener</h1>
<script>
window.matrixFixtureReady = true;
window.openMatrixPopup = function (label, protect) {
  var labelJs = JSON.stringify(String(label));
  var protectJs = protect ? 'true' : 'false';
  var source = '<!doctype html><html><head><meta charset="utf-8"><title>popup</title></head><body><h1>popup</h1><script>'
    + 'var label = ' + labelJs + ';'
    + 'document.title = "KUMIKO-MW " + label + " opener=" + (window.opener ? "yes" : "no");'
    + 'document.querySelector("h1").textContent = document.title;'
    + 'if (' + protectJs + ') { window.addEventListener("beforeunload", function (event) { event.preventDefault(); event.returnValue = ""; }); }'
    + '<\\/script></body></html>';
  var url = URL.createObjectURL(new Blob([source], { type: 'text/html' }));
  var popup = window.open(url, '_blank', 'width=430,height=310');
  return { opened: !!popup, url: url };
};
</script>
</body></html>'''

simple_html = b'''<!doctype html><html><head><meta charset="utf-8"><title>kumiko multiwindow memory fixture</title></head><body>
<h1>multiwindow memory fixture</h1>
<script>
window.matrixFixtureReady = true;
window.memoryBallast = [];
for (var index = 0; index < 12; index += 1) {
  var bytes = new Uint8Array(1024 * 1024);
  for (var offset = 0; offset < bytes.length; offset += 4096) bytes[offset] = index + offset;
  window.memoryBallast.push(bytes);
}
</script>
</body></html>'''

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def send_html(self, body):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/opener"):
            self.send_html(opener_html)
        elif self.path.startswith("/simple"):
            self.send_html(simple_html)
        else:
            body = b"not found"
            self.send_response(404)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
PYEOF

python3 "$TMPDIR_MW/server.py" >"$TMPDIR_MW/server.log" 2>&1 &
SERVER_PID=$!
ready=0
i=0
while [ "$i" -lt 50 ]; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "multiwindow fixture server exited during startup:" >&2
    cat "$TMPDIR_MW/server.log" >&2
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
  echo "multiwindow fixture server did not listen on 127.0.0.1:$PORT" >&2
  cat "$TMPDIR_MW/server.log" >&2
  exit 1
fi

set +e
nsh test --target macos --fps -v multiwindow-real-unfocused.test.ts >"$TMPDIR_MW/real-unfocused.log" 2>&1
unfocused_status=$?
nsh test --target macos --foreground --filter "foreground native popup" window-popup-matrix.test.ts >"$TMPDIR_MW/popup.log" 2>&1
popup_status=$?
nsh test --target macos --filter "popup exposure" window-popup-matrix.test.ts >"$TMPDIR_MW/commands.log" 2>&1
commands_status=$?
nsh test --target macos --foreground --fps -v multiwindow-real.test.ts >"$TMPDIR_MW/real.log" 2>&1
real_status=$?
set -e

echo "=== multiwindow placement/teardown/autosleep (real macOS, background) ==="
cat "$TMPDIR_MW/real-unfocused.log"
echo "=== multiwindow popup matrix (real macOS) ==="
cat "$TMPDIR_MW/popup.log"
echo "=== multiwindow popup command routing (real macOS) ==="
cat "$TMPDIR_MW/commands.log"
echo "=== multiwindow focus/ownership lifecycle (real macOS, foreground) ==="
cat "$TMPDIR_MW/real.log"

memory_status=0
if [ "$unfocused_status" -eq 0 ]; then
  python3 - "$TMPDIR_MW/real-unfocused.log" <<'PYEOF' || memory_status=$?
import re
import sys

path = sys.argv[1]
last_memory = None
last_objects = None
open_sample = None
complete_sample = None
interval_memory = []
in_interval = False

for line in open(path, errors="replace"):
    memory_match = re.search(r"\bmem ([0-9]+(?:\.[0-9]+)?) MB", line)
    objects_match = re.search(r"\bobjects ([0-9]+)", line)
    if memory_match:
        last_memory = float(memory_match.group(1))
        if in_interval:
            interval_memory.append(last_memory)
    if objects_match:
        last_objects = int(objects_match.group(1))
    if "MW PHASE windows-open" in line:
        open_sample = (last_memory, last_objects)
        in_interval = True
    elif "MW PHASE complete" in line:
        complete_sample = (last_memory, last_objects)
        break

if open_sample is None or complete_sample is None or open_sample[0] is None or complete_sample[0] is None:
    print("MW HOST MEMORY unavailable: fps memory samples or autosleep phase markers missing")
    sys.exit(1)

open_memory, open_objects = open_sample
complete_memory, complete_objects = complete_sample
delta = complete_memory - open_memory
peak = max(interval_memory) if interval_memory else complete_memory
print(
    "MW HOST MEMORY windows-open={:.1f} MB complete={:.1f} MB delta={:+.1f} MB peak={:.1f} MB objects {} -> {} "
    "(host process only; WebKit WebContent memory is externally managed and not attributed)".format(
        open_memory,
        complete_memory,
        delta,
        peak,
        open_objects if open_objects is not None else "?",
        complete_objects if complete_objects is not None else "?",
    )
)
# A conservative regression gate for the browser shell process. This is not a
# total-browser-memory claim: macOS places page memory in WebKit XPC processes.
if delta > 16.0:
    print("MW HOST MEMORY FAIL: shell memory grew by more than 16 MB during autosleep/close")
    sys.exit(1)
PYEOF
fi

cp "$TMPDIR_MW/real-unfocused.log" /tmp/kumiko-m9-multiwindow-real-unfocused.log
cp "$TMPDIR_MW/popup.log" /tmp/kumiko-m9-popup-real.log
cp "$TMPDIR_MW/commands.log" /tmp/kumiko-m9-popup-commands.log
cp "$TMPDIR_MW/real.log" /tmp/kumiko-m9-multiwindow-real.log

if [ "$unfocused_status" -ne 0 ] || [ "$popup_status" -ne 0 ] || [ "$commands_status" -ne 0 ] || [ "$real_status" -ne 0 ] || [ "$memory_status" -ne 0 ]; then
  echo "MULTIWINDOW REAL FAIL unfocused=$unfocused_status popup=$popup_status commands=$commands_status real=$real_status memory=$memory_status" >&2
  exit 1
fi

echo "MULTIWINDOW REAL PASS"
