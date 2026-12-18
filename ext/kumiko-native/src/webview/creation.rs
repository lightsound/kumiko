//! Construction of one component's WebKit configuration and web view,
//! including adoption of the process-wide prewarmed spare.

use objc2::{
    DefinedClass, msg_send,
    rc::{Allocated, Retained, Weak},
    runtime::AnyObject,
};
use objc2_foundation::{NSRect, NSString};

use super::{
    class,
    handler::KumikoWebHandler,
    observer::{KumikoWebObserver, set_web_observation},
    prewarm, set_draws_background_transparent,
    webkit_types::{
        WKPreferencesExt, WKWebViewConfiguration, WKWebViewConfigurationExt, WKWebsiteDataStore,
        WKWebsiteDataStoreExt,
    },
};
use crate::extensions;

/// Makes the configuration and web view of one component; `None` when a
/// WebKit class or object is missing. A prewarmed spare is reused when one is
/// available: user scripts and the script-message handler are per-component
/// state added through the shared user-content controller after creation,
/// while the spare's fixed configuration choices are the component's typical
/// ones.
pub(super) fn make_web(
    handler: &KumikoWebHandler,
    observer: &KumikoWebObserver,
    incognito: bool,
) -> Option<(Retained<WKWebViewConfiguration>, Retained<AnyObject>)> {
    // SAFETY: WebKit's documented API, sent dynamically after WebKit is loaded.
    unsafe {
        (|| {
            // The process-wide spare is tied to the default persistent data
            // store. Incognito components fail closed into a fresh configuration
            // instead of reusing it; the data store is fixed at WKWebView creation.
            let spare = if incognito {
                None
            } else {
                prewarm::take_spare()
                    .filter(|(config, _)| extensions::configuration_matches_controller(config))
            };
            let prewarm_adopted = spare.is_some();
            let (config, web) = if let Some(spare) = spare {
                spare
            } else {
                let config = WKWebViewConfiguration::new_configuration()?;
                prewarm::share_process_pool(&config);
                let preferences = WKWebViewConfigurationExt::preferences(&*config);
                preferences.set_element_fullscreen_enabled(true);
                // Standard browser popup posture: WebKit's macOS default YES
                // lets any page window.open() without user interaction. With
                // NO, WebKit requires transient user activation itself, ahead
                // of kumiko's own burst budget and close protection.
                preferences.set_java_script_can_open_windows_automatically(false);
                if incognito {
                    // WKWebsiteDataStore.h documents +nonPersistentDataStore:
                    // "no data will be written to the file system" and it is
                    // the documented store for implementing private browsing.
                    // If it is unavailable, creation must fail rather than
                    // silently become persistent.
                    let store = WKWebsiteDataStore::non_persistent_store()?;
                    config.set_website_data_store(&store);
                } else {
                    extensions::attach_to_configuration(&config);
                    // Made on first use; the WKWebView would otherwise. This is
                    // the default persistent store, left implicit as before.
                    let _ = config.website_data_store();
                }
                let _ = config.process_pool_object();
                let alloc: Allocated<AnyObject> = msg_send![class(c"WKWebView")?, alloc];
                let web: Retained<AnyObject> = msg_send![
                    alloc,
                    initWithFrame: NSRect::ZERO,
                    configuration: &*config
                ];
                (config, web)
            };
            handler.ivars().prewarm_adopted.set(prewarm_adopted);
            let content = config.user_content_controller();
            let _: () = msg_send![
                &content,
                addScriptMessageHandler: &**handler,
                name: &*NSString::from_str("nsh")
            ];
            *handler.ivars().web.borrow_mut() = Some(Weak::from(&web));
            let _: () = msg_send![&web, setNavigationDelegate: &**handler];
            let _: () = msg_send![&web, setUIDelegate: &**handler];
            set_web_observation(&web, observer, true);
            // Transparent by default: a page without a background shows the
            // view behind it, the way the node's background expects. This is
            // the deliberate drawsBackground KVC exception documented at the
            // helper; its private-implementation guard skips the write if a
            // future WebKit removes the key.
            set_draws_background_transparent(&web);
            Some((config, web))
        })()
    }
}
