//! The `kumiko/webview` native component: a WKWebView hosted as a registered
//! native component, with the parts of nsh's web view the browser shell uses.

use std::rc::Rc;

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
mod loading;
mod navigation_policy;
mod navigation_state;
mod notification;
mod observer;
mod pdf;
mod permissions;
mod popup;
mod prewarm;
mod vault;
mod webkit_runtime;

pub use component::KumikoWebView;
use creation::make_web;
use downloads::Downloads;
use handler::KumikoWebHandler;
use loading::{evaluate_javascript, load_url};
use navigation_state::web_url;
use observer::{KumikoWebObserver, set_web_observation};
pub(crate) use prewarm::prewarm_later;
pub(super) use webkit_runtime::set_draws_background_transparent;
use webkit_runtime::{as_view, forwarded_object};
pub(crate) use webkit_runtime::{class, webkit};

use crate::extensions;
use nsh_core::{JsonValue, element::codes};
use nsh_platform_apple::web_evaluation::Evaluations;
use nsh_platform_macos::ComponentContext;
use objc2::{
    DefinedClass, msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyObject, Bool},
};
use objc2_app_kit::{NSAutoresizingMaskOptions, NSView};
use objc2_foundation::{NSString, NSURL};
use serde_json::json;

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
    content_rule_lists_attached: Vec<Retained<AnyObject>>,
}

impl WebState {
    /// Makes the configuration and web view after the mount frame. The first
    /// WKWebView of a process is expensive enough that doing it in the
    /// component factory would stall the surface that mounts it.
    fn initialize(&mut self) {
        if self.init_started || self.web.is_some() || self.unavailable {
            return;
        }
        self.init_started = true;
        if !webkit() {
            self.initialization_failed("WebKit could not be loaded");
            return;
        }
        let Some((config, web)) = make_web(&self.handler, &self.observer, self.props.incognito)
        else {
            self.initialization_failed("WKWebView could not be created");
            return;
        };
        // SAFETY: a WKWebView is an NSView.
        unsafe {
            let view = as_view(&web);
            view.setFrame(self.container.bounds());
            view.setAutoresizingMask(
                NSAutoresizingMaskOptions::ViewWidthSizable
                    | NSAutoresizingMaskOptions::ViewHeightSizable,
            );
            self.container.addSubview(view);
        }
        self.evaluations.set_web(Some(&web));
        self.extension_tab = (!self.browser_closed)
            .then(|| {
                extensions::register_tab(
                    &web,
                    self.props.incognito,
                    self.props.browser_order,
                    self.props.browser_active,
                )
            })
            .flatten();
        self.config = Some(config);
        self.web = Some(web);
        self.apply_all();
        let pending = std::mem::take(&mut self.pending_commands);
        for (name, args) in pending {
            self.run_command(&name, &args);
        }
    }

    /// Applies the browser shell's committed close independently of native
    /// view destruction. JS/native ownership can keep a removed webview object
    /// alive after its row leaves the window, but the extension-facing tab
    /// must close exactly when the browser model says it closed.
    fn close_browser_tab(&mut self) {
        self.browser_closed = true;
        if let Some(tab) = self.extension_tab.take() {
            extensions::unregister_tab(&tab);
        }
    }

    /// Reports an unavailable web view and settles what was queued for it:
    /// evaluations answer their abort error, the other commands are no-ops.
    fn initialization_failed(&mut self, message: &str) {
        self.unavailable = true;
        self.cx.emit(
            "error",
            json!({
                "message": message,
                "code": codes::UNAVAILABLE,
            }),
        );
        let pending = std::mem::take(&mut self.pending_commands);
        for (name, args) in pending {
            self.run_command(&name, &args);
        }
    }

    fn apply_all(&mut self) {
        self.apply_content_blocking();
        self.install_user_scripts();
        self.apply_user_agent();
        self.apply_java_script_enabled();
        self.apply_back_forward_gestures();
        self.apply_page_zoom();
        self.load_prop_source();
    }

    /// Attaches or detaches the process-wide compiled rules on this view's
    /// user-content controller. This runs before the initial load in
    /// `apply_all`; later changes, like every content-controller mutation,
    /// affect resource loads of future navigations rather than resources
    /// already loaded in the current document.
    fn apply_content_blocking(&mut self) {
        let Some(config) = self.config.clone() else {
            return;
        };
        // Rule-list objects are immutable and identity-stable: pointer
        // equality decides whether a list is already attached.
        let ptr = |list: &Retained<AnyObject>| &**list as *const AnyObject as usize;
        let desired = if self.props.content_blocking {
            content_blocking::lists()
        } else {
            Vec::new()
        };
        // SAFETY: WebKit's documented WKUserContentController rule-list API.
        unsafe {
            let content: Retained<AnyObject> = msg_send![&config, userContentController];
            let stale: Vec<Retained<AnyObject>> = self
                .content_rule_lists_attached
                .iter()
                .filter(|attached| !desired.iter().any(|list| ptr(list) == ptr(attached)))
                .cloned()
                .collect();
            for list in &stale {
                let _: () = msg_send![&content, removeContentRuleList: &**list];
            }
            if !stale.is_empty() {
                self.content_rule_lists_attached
                    .retain(|attached| desired.iter().any(|list| ptr(list) == ptr(attached)));
            }
            for list in desired {
                let present = self
                    .content_rule_lists_attached
                    .iter()
                    .any(|attached| ptr(attached) == ptr(&list));
                if !present {
                    let _: () = msg_send![&content, addContentRuleList: &*list];
                    self.content_rule_lists_attached.push(list);
                }
            }
        }
    }

    fn install_user_scripts(&mut self) {
        let Some(web) = &self.web else { return };
        // SAFETY: WebKit's documented API.
        unsafe {
            let config: Retained<AnyObject> = msg_send![web, configuration];
            let content: Retained<AnyObject> = msg_send![&config, userContentController];
            let _: () = msg_send![&content, removeAllUserScripts];
            let add = |source: &str, at_end: bool| {
                let Some(cls) = class(c"WKUserScript") else {
                    return;
                };
                let alloc: Allocated<AnyObject> = msg_send![cls, alloc];
                // WKUserScriptInjectionTime: 0 at document start, 1 at its end.
                let script: Retained<AnyObject> = msg_send![
                    alloc,
                    initWithSource: &*NSString::from_str(source),
                    injectionTime: at_end as isize,
                    forMainFrameOnly: Bool::YES
                ];
                let _: () = msg_send![&content, addUserScript: &*script];
            };
            add(BRIDGE, false);
            if let Some(js) = &self.props.injected_java_script_before {
                add(js, false);
            }
            if let Some(js) = &self.props.injected_java_script {
                add(js, true);
            }
        }
    }

    fn apply_user_agent(&mut self) {
        let Some(web) = &self.web else { return };
        let user_agent = self.props.user_agent.as_deref().map(NSString::from_str);
        // SAFETY: WebKit's documented API.
        unsafe {
            let _: () = msg_send![web, setCustomUserAgent: user_agent.as_deref()];
        }
    }

    fn apply_java_script_enabled(&mut self) {
        let Some(web) = &self.web else { return };
        if !self.props.java_script_enabled {
            self.evaluations.scripts_disabled();
        }
        // SAFETY: WebKit's documented API.
        unsafe {
            let config: Retained<AnyObject> = msg_send![web, configuration];
            let prefs: Retained<AnyObject> = msg_send![&config, defaultWebpagePreferences];
            let _: () = msg_send![
                &prefs,
                setAllowsContentJavaScript: Bool::new(self.props.java_script_enabled)
            ];
        }
    }

    fn apply_back_forward_gestures(&mut self) {
        let Some(web) = &self.web else { return };
        // SAFETY: WebKit's documented API.
        unsafe {
            let _: () = msg_send![
                web,
                setAllowsBackForwardNavigationGestures: Bool::new(self.props.back_forward_gestures)
            ];
        }
    }

    fn apply_page_zoom(&mut self) {
        let Some(web) = &self.web else { return };
        // SAFETY: WebKit's documented pageZoom property (macOS 11+), the zoom
        // Safari's command-plus/minus changes. It scales layout rather than
        // the pinch-zoom magnification.
        unsafe {
            let _: () = msg_send![web, setPageZoom: self.props.page_zoom];
        }
    }

    fn load_prop_source(&mut self) {
        if let Some(html) = self.props.html.clone() {
            self.load_html(&html);
        } else if let Some(src) = self.props.src.clone().filter(|src| !src.is_empty()) {
            self.load_src(&src);
        }
    }

    fn load_src(&mut self, src: &str) {
        let Some(web) = &self.web else { return };
        self.evaluations.navigated();
        self.handler.mark_shell_file_load(src);
        load_url(web, src);
    }

    fn load_html(&mut self, html: &str) {
        let Some(web) = &self.web else { return };
        self.evaluations.navigated();
        self.handler.ivars().vault.note_html_load();
        let base_url = self
            .props
            .base_url
            .as_deref()
            .map(NSString::from_str)
            .and_then(|base| NSURL::URLWithString(&base));
        // SAFETY: WebKit's documented API.
        unsafe {
            let _: Option<Retained<AnyObject>> = msg_send![
                web,
                loadHTMLString: &*NSString::from_str(html),
                baseURL: base_url.as_deref()
            ];
        }
    }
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
