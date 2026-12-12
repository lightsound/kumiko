#!/bin/sh
# Run a command with a throwaway self-signed TLS server on 127.0.0.1:18443.
# The server and certificate are always removed when the command exits.
set -eu

PORT=18443
TMPDIR_TLS=$(mktemp -d /tmp/kumiko-webview-tls.XXXXXX)
FILE_FIXTURE=/tmp/kumiko-webview-file-test.html
FILE_FIXTURE_CREATED=0
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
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
  set -- env KUMIKO_WEBVIEW_TEST_DIALOGS=1 nsh test --target macos kumiko-webview.test.tsx
fi

"$@"
