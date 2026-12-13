// live webview refs by tab id, in a leaf module so the close-flow state
// machine can reach them without a viewport/closeflow module cycle. the
// viewport keeps re-exporting this map for its existing callers.
import type { KumikoWebViewRef } from "./panels/kumiko-webview";

export const webRefs = new Map<string, KumikoWebViewRef>();
