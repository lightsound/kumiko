#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
. "$ROOT/scripts/real-harness-lock.sh"

if [ -e "$KUMIKO_REAL_HARNESS_LOCK_DIR" ]; then
  echo "real harness lock self-test refuses to start while $KUMIKO_REAL_HARNESS_LOCK_DIR exists" >&2
  exit 1
fi

sh -c '. "$1/scripts/real-harness-lock.sh"; kumiko_real_harness_lock_acquire; sleep 1; kumiko_real_harness_lock_release' sh "$ROOT" &
holder=$!
sleep 0.2

set +e
contention_output=$(sh -c '. "$1/scripts/real-harness-lock.sh"; kumiko_real_harness_lock_acquire' sh "$ROOT" 2>&1)
contention_status=$?
set -e
wait "$holder"

if [ "$contention_status" -eq 0 ]; then
  echo "real harness lock self-test failed: concurrent acquisition succeeded" >&2
  exit 1
fi
case "$contention_output" in
  *"refusing concurrent harness run"*) ;;
  *)
    echo "real harness lock self-test failed: unexpected contention output: $contention_output" >&2
    exit 1
    ;;
esac

sh -c '. "$1/scripts/real-harness-lock.sh"; kumiko_real_harness_lock_acquire; kumiko_real_harness_lock_release' sh "$ROOT"
if [ -e "$KUMIKO_REAL_HARNESS_LOCK_DIR" ]; then
  echo "real harness lock self-test failed: lock remains after release" >&2
  exit 1
fi

echo "real harness lock self-test pass"
