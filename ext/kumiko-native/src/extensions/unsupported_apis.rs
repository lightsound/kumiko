use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSSet, NSString};

use super::{PRODUCTION_UNSUPPORTED_APIS, TEST_UNSUPPORTED_APIS_ENV, test_fixture_configured};

pub(super) fn unsupported_apis_for_context() -> Vec<String> {
    // The comma-separated override exists only so the real-macOS fixture can
    // measure WebKit's documented unsupportedAPIs behavior empirically. It is
    // read only in fixture mode; production always uses the compiled mask.
    if test_fixture_configured()
        && let Ok(configured) = std::env::var(TEST_UNSUPPORTED_APIS_ENV)
    {
        return configured
            .split(',')
            .map(str::trim)
            .filter(|entry| !entry.is_empty())
            .map(str::to_owned)
            .collect();
    }
    PRODUCTION_UNSUPPORTED_APIS
        .iter()
        .map(|entry| (*entry).to_owned())
        .collect()
}

/// Applies the context's unsupported-API mask before loading. Every string is
/// passed exactly as documented for `WKWebExtensionContext.unsupportedAPIs`;
/// WebKit silently ignores entries it does not support masking.
///
/// # Safety
///
/// `context` must be a live, not-yet-loaded WKWebExtensionContext on the main
/// thread.
pub(super) unsafe fn apply_unsupported_apis(context: &AnyObject) {
    let unsupported = unsupported_apis_for_context();
    if unsupported.is_empty() {
        return;
    }
    let strings: Vec<Retained<NSString>> = unsupported
        .iter()
        .map(|entry| NSString::from_str(entry))
        .collect();
    let set = NSSet::from_retained_slice(&strings);
    // SAFETY: documented WKWebExtensionContext.unsupportedAPIs, set before
    // load as the header requires.
    unsafe {
        let _: () = msg_send![context, setUnsupportedAPIs: &*set];
    }
}
