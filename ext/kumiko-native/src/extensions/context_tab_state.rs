use objc2::{
    msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool},
};

use super::{
    KumikoExtensionWindow, TAB_CHANGED_LOADING, TAB_CHANGED_TITLE, TAB_CHANGED_URL, TabRegistry,
};

/// Replays the live browser-window/tab state into a newly loaded context.
/// Controller-level `didOpen*` calls made before this context existed only
/// broadcast to contexts loaded at that moment, so a context that finishes
/// loading after a webview registered would otherwise have an empty tab set.
///
/// # Safety
///
/// `context` must be a live loaded WKWebExtensionContext on the main thread.
pub(super) unsafe fn sync_context_tab_state(
    context: &AnyObject,
    window: &Retained<KumikoExtensionWindow>,
    registry: &TabRegistry,
) {
    // SAFETY: documented per-context lifecycle methods from
    // WKWebExtensionContext.h. Window registration precedes tab registration,
    // and activation is replayed only for the active tab; WebKit derives
    // selection/highlighting from that activation and the adapter state.
    unsafe {
        let _: () = msg_send![context, didOpenWindow: &**window];
        let _: () = msg_send![context, didFocusWindow: &**window];
        let tabs = registry.ordered_tabs();
        for tab in &tabs {
            let _: () = msg_send![context, didOpenTab: &**tab];
            let _: () = msg_send![
                context,
                didChangeTabProperties: TAB_CHANGED_LOADING | TAB_CHANGED_TITLE | TAB_CHANGED_URL,
                forTab: &**tab
            ];
        }
        if let Some(active) = registry.active_tab() {
            let _: () = msg_send![
                context,
                didActivateTab: &*active,
                previousActiveTab: std::ptr::null::<AnyObject>()
            ];
        }
    }
}

/// Removes the live tab registrations from one context before unloading it.
/// The user-visible tabs remain open in kumiko; these messages only make the
/// extension-visible lifecycle honest and prevent a reloaded/reused context
/// from accumulating stale or duplicate tab state.
///
/// # Safety
///
/// `context` must be a live WKWebExtensionContext on the main thread.
pub(super) unsafe fn close_context_tab_state(context: &AnyObject, registry: &TabRegistry) {
    // SAFETY: documented per-context lifecycle method. The browser window is
    // genuinely still open, so only tab registrations are closed here.
    unsafe {
        for tab in registry.live_tabs() {
            let _: () = msg_send![
                context,
                didCloseTab: &*tab,
                windowIsClosing: Bool::NO
            ];
        }
    }
}
