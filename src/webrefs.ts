// live webview refs by tab id, in a leaf module so the close-flow state
// machine can reach them without a viewport/closeflow module cycle. the
// viewport keeps re-exporting this map for its existing callers.
import type { KumikoWebViewRef } from "./panels/kumiko-webview";

export const webRefs = new Map<string, KumikoWebViewRef>();

// synchronous commit signal for the extension-facing tab model. reactive
// unmount is too late: JS/native ownership can keep the removed component
// alive, while deleting its row also prevents a final prop update from landing.
export function signalBrowserClose(id: string) {
  try {
    webRefs.get(id)?.browserClose();
  } catch {
    // a dead or already-unmounted webview cannot carry the signal; native Drop
    // remains the backstop and close bookkeeping must never throw because of it
  }
}
