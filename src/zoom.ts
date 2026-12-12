// page zoom arithmetic and the page-local zoom script. NSH has no native
// pageZoom setter, so the webview applies CSS zoom imperatively; the entity
// only carries the level that should be restored after navigation.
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

// WKWebView supports the non-standard CSS zoom property used here. The body
// transform branch is only a fallback for engines without it.
function pageZoomScript(zoom: number): string {
  const z = clampPageZoom(zoom);
  return `(function(){var z=${JSON.stringify(z)};var de=document.documentElement;if(!de)return;if('zoom' in de.style){de.style.zoom=z===1?'':String(z);return;}var b=document.body;if(!b)return;var k='__kumikoZoomStyle';if(z===1){var old=b[k];if(old){b.style.transform=old.transform;b.style.transformOrigin=old.origin;b.style.width=old.width;try{delete b[k];}catch(e){b[k]=null;}}return;}if(!b[k])b[k]={transform:b.style.transform,origin:b.style.transformOrigin,width:b.style.width};b.style.transformOrigin='0 0';b.style.transform='scale('+z+')';b.style.width=(100/z)+'%';})();`;
}

export function applyPageZoom(web: { injectJavaScript(script: string): void } | null | undefined, zoom: unknown) {
  if (!web) return;
  try { web.injectJavaScript(pageZoomScript(pageZoomOf(zoom))); } catch {}
}
