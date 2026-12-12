// page zoom arithmetic. the native webview applies the entity's level through
// WKWebView.pageZoom; this module owns only clamping and stepping.
const MIN_PAGE_ZOOM = 0.5;
const MAX_PAGE_ZOOM = 2.0;
const PAGE_ZOOM_STEP = 0.1;

export type PageZoomCommand = "in" | "out" | "reset";

export function clampPageZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_PAGE_ZOOM, Math.max(MIN_PAGE_ZOOM, value));
}

export function pageZoomOf(value: unknown): number {
  return typeof value === "number" ? clampPageZoom(value) : 1;
}

export function nextPageZoom(current: unknown, command: PageZoomCommand): number {
  if (command === "reset") return 1;
  const delta = command === "in" ? PAGE_ZOOM_STEP : -PAGE_ZOOM_STEP;
  return clampPageZoom(Math.round((pageZoomOf(current) + delta) * 100) / 100);
}
