MYBRO_REAL_HARNESS_LOCK_DIR="/tmp/mybro-real-harness.lock"
mybro_real_harness_lock_acquired=0

mybro_real_harness_lock_acquire() {
  attempts=0
  while [ "$attempts" -lt 2 ]; do
    if mkdir "$MYBRO_REAL_HARNESS_LOCK_DIR" 2>/dev/null; then
      printf '%s\n' "$$" >"$MYBRO_REAL_HARNESS_LOCK_DIR/pid"
      mybro_real_harness_lock_acquired=1
      return 0
    fi

    owner=""
    if [ -f "$MYBRO_REAL_HARNESS_LOCK_DIR/pid" ]; then
      owner=$(cat "$MYBRO_REAL_HARNESS_LOCK_DIR/pid" 2>/dev/null || true)
    fi

    if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
      echo "another real macOS harness is running (pid $owner); refusing concurrent harness run" >&2
      return 1
    fi

    if [ -z "$owner" ]; then
      echo "real harness lock exists without a readable owner pid: $MYBRO_REAL_HARNESS_LOCK_DIR" >&2
      return 1
    fi

    rm -f "$MYBRO_REAL_HARNESS_LOCK_DIR/pid"
    if ! rmdir "$MYBRO_REAL_HARNESS_LOCK_DIR" 2>/dev/null; then
      echo "real harness lock contains unexpected files: $MYBRO_REAL_HARNESS_LOCK_DIR" >&2
      return 1
    fi
    attempts=$((attempts + 1))
  done

  echo "could not acquire the real macOS harness lock" >&2
  return 1
}

mybro_real_harness_lock_release() {
  if [ "$mybro_real_harness_lock_acquired" != 1 ]; then
    return 0
  fi
  owner=""
  if [ -f "$MYBRO_REAL_HARNESS_LOCK_DIR/pid" ]; then
    owner=$(cat "$MYBRO_REAL_HARNESS_LOCK_DIR/pid" 2>/dev/null || true)
  fi
  if [ "$owner" = "$$" ]; then
    rm -f "$MYBRO_REAL_HARNESS_LOCK_DIR/pid"
    rmdir "$MYBRO_REAL_HARNESS_LOCK_DIR" 2>/dev/null || true
  fi
  mybro_real_harness_lock_acquired=0
}
