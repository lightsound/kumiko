// bundled tracker/ad content blocking setting. the setting rides in the
// session blob like the search engine; the rules themselves never leave the
// repository and are compiled by the native webview component.
import { signal } from "nsh";

export const contentBlockingEnabled = signal(true);

// protection is the default: only an explicit persisted boolean false turns
// it off, while missing or malformed values sanitize back on.
export function contentBlockingEnabledFrom(state: unknown): boolean {
  if (!state || typeof state !== "object") return true;
  return (state as { contentBlocking?: unknown }).contentBlocking !== false;
}
