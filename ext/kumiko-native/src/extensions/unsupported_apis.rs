use objc2::rc::Retained;
use objc2_foundation::{NSSet, NSString};

use super::{
    PRODUCTION_UNSUPPORTED_APIS, TEST_UNSUPPORTED_APIS_ENV, test_fixture_configured,
    webkit_types::UnloadedWebExtensionContext,
};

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

/// Applies the context's unsupported-API mask on the main thread. Every
/// string is passed exactly as documented for
/// `WKWebExtensionContext.unsupportedAPIs`; WebKit silently ignores entries
/// it does not support masking. The header allows the mask only while the
/// context is not loaded, which the `UnloadedWebExtensionContext` parameter
/// type proves.
pub(super) fn apply_unsupported_apis(context: &UnloadedWebExtensionContext) {
    let unsupported = unsupported_apis_for_context();
    if unsupported.is_empty() {
        return;
    }
    let strings: Vec<Retained<NSString>> = unsupported
        .iter()
        .map(|entry| NSString::from_str(entry))
        .collect();
    let set = NSSet::from_retained_slice(&strings);
    context.set_unsupported_apis(&set);
}
