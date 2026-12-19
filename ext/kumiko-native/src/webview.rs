//! The `kumiko/webview` native component: a WKWebView hosted as a registered
//! native component, with the parts of nsh's web view the browser shell uses.

use std::rc::Rc;

mod apply;
mod authentication;
mod close_probe;
mod commands;
mod component;
pub(crate) mod content_blocking;
mod creation;
mod dialogs;
mod downloads;
mod filter_convert;
mod geolocation;
mod handler;
mod input;
mod lifecycle;
mod loading;
mod media_capture;
mod navigation_policy;
mod navigation_state;
mod notification;
mod observer;
mod pdf;
mod permissions;
mod popup;
mod prewarm;
mod snapshot;
mod vault;
mod webkit_runtime;
mod webkit_types;

pub use component::KumikoWebView;
use downloads::Downloads;
use handler::KumikoWebHandler;
use loading::evaluate_javascript;
use navigation_state::web_url;
use observer::{KumikoWebObserver, set_web_observation};
pub(crate) use prewarm::prewarm_later;
use webkit_runtime::as_view;
pub(super) use webkit_runtime::set_draws_background_transparent;
pub(crate) use webkit_runtime::{class, webkit};

use crate::extensions;
use nsh_core::JsonValue;
use nsh_platform_apple::web_evaluation::Evaluations;
use nsh_platform_macos::ComponentContext;
use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_app_kit::NSView;
use objc2_foundation::NSString;

/// Lets pages talk to the app: `window.nsh.postMessage(data)`.
const BRIDGE: &str = "window.nsh = window.nsh || { postMessage: function (data) { window.webkit.messageHandlers.nsh.postMessage(String(data)); } };";

/// The props of `kumiko/webview`, as the latest value of each arrived.
struct Props {
    src: Option<String>,
    injected_java_script: Option<String>,
    injected_java_script_before: Option<String>,
    user_agent: Option<String>,
    java_script_enabled: bool,
    back_forward_gestures: bool,
    page_zoom: f64,
    html: Option<String>,
    base_url: Option<String>,
    download_directory: Option<String>,
    incognito: bool,
    content_blocking: bool,
    browser_active: bool,
    browser_order: f64,
}

impl Default for Props {
    fn default() -> Self {
        Self {
            src: None,
            injected_java_script: None,
            injected_java_script_before: None,
            user_agent: None,
            java_script_enabled: true,
            back_forward_gestures: false,
            page_zoom: 1.0,
            html: None,
            base_url: None,
            download_directory: None,
            incognito: false,
            content_blocking: true,
            browser_active: false,
            browser_order: f64::INFINITY,
        }
    }
}

/// The native object graph of one `kumiko/webview`.
struct WebState {
    container: Retained<NSView>,
    cx: ComponentContext,
    evaluations: Rc<Evaluations>,
    handler: Retained<KumikoWebHandler>,
    observer: Retained<KumikoWebObserver>,
    downloads: Rc<Downloads>,
    config: Option<Retained<AnyObject>>,
    web: Option<Retained<AnyObject>>,
    extension_tab: Option<Retained<extensions::KumikoExtensionTab>>,
    browser_closed: bool,
    props: Props,
    init_started: bool,
    unavailable: bool,
    pending_commands: Vec<(String, JsonValue)>,
    content_rule_lists_attached: Vec<Retained<webkit_types::WKContentRuleList>>,
}

impl Drop for WebState {
    fn drop(&mut self) {
        if let Some(tab) = self.extension_tab.take() {
            extensions::unregister_tab(&tab);
        }
        self.handler.geolocation_shutdown();
        self.handler.notifications_shutdown();
        self.handler.vault_shutdown();
        self.evaluations.dispose();
        self.downloads.cancel_all();
        // SAFETY: breaks the cycle web view → configuration → content
        // controller → handler and stops the page.
        unsafe {
            if let Some(web) = &self.web {
                set_web_observation(web, &self.observer, false);
                let _: () = msg_send![web, stopLoading];
                let _: () = msg_send![web, setNavigationDelegate: std::ptr::null::<AnyObject>()];
                let _: () = msg_send![web, setUIDelegate: std::ptr::null::<AnyObject>()];
            }
            if let Some(config) = &self.config {
                let content: Retained<AnyObject> = msg_send![config, userContentController];
                let _: () = msg_send![
                    &content,
                    removeScriptMessageHandlerForName: &*NSString::from_str("nsh")
                ];
            }
        }
    }
}
