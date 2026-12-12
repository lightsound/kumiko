// Pure load-progress bar state: native progress is a noisy page signal, so the
// viewport clamps it and derives visibility from the navigation loading flag.
export function clampLoadProgress(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function loadProgressPercent(loading: boolean, value: unknown): number {
  return loading ? clampLoadProgress(value) * 100 : 0;
}

export function loadProgressVisible(loading: boolean, value: unknown): boolean {
  return loadProgressPercent(loading, value) > 0;
}
