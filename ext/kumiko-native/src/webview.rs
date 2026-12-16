//! The `kumiko/webview` native component: a WKWebView hosted as a registered
//! native component, with the parts of nsh's web view the browser shell uses.

use std::{cell::RefCell, ffi::c_void, rc::Rc};

mod close_probe;
pub(crate) mod content_blocking;
mod dialogs;
mod downloads;
mod filter_convert;
mod geolocation;
mod handler;
mod input;
mod navigation_policy;
mod navigation_state;
mod notification;
mod pdf;
mod permissions;
mod popup;
mod prewarm;
mod vault;
mod webkit_runtime;

use downloads::Downloads;
use handler::KumikoWebHandler;
use navigation_policy::{file_read_scope, js_string};
use navigation_state::{web_loading, web_url};
pub(crate) use prewarm::prewarm_later;
pub(super) use webkit_runtime::set_draws_background_transparent;
use webkit_runtime::{as_view, describe, forwarded_object};
pub(crate) use webkit_runtime::{class, webkit};

use crate::extensions;
use nsh_core::{EventPayload, JsonValue, PayloadValue, element::codes};
use nsh_platform_apple::web_evaluation::Evaluations;
use nsh_platform_macos::{ComponentContext, NativeComponent};
use objc2::{
    ClassType, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::{Allocated, Retained, Weak},
    runtime::{AnyClass, AnyObject, Bool},
};
use objc2_app_kit::{NSAutoresizingMaskOptions, NSView};
use objc2_foundation::{
    NSKeyValueObservingOptions, NSObject, NSObjectProtocol, NSRect, NSString, NSURL,
    NSURLErrorFailingURLErrorKey,
};
use serde_json::json;

/// Lets pages talk to the app: `window.nsh.postMessage(data)`.
const BRIDGE: &str = "window.nsh = window.nsh || { postMessage: function (data) { window.webkit.messageHandlers.nsh.postMessage(String(data)); } };";

/// The context of kumiko's own KVO registrations. Using this observer class's
/// address keeps it distinct from observations a superclass or WebKit makes.
fn kumiko_kvo_context() -> *mut c_void {
    KumikoWebObserver::class() as *const AnyClass as *mut c_void
}

struct KumikoWebObserverIvars {
    /// The handler is owned by the component state, not by this observer.
    /// Keeping it weak means webview -> observer (if KVO retains observers)
    /// never becomes a cycle, and the observer is inert after teardown.
    handler: Weak<KumikoWebHandler>,
}

define_class!(
    /// Old-style KVO observer for the documented `URL`, `title` and
    /// `estimatedProgress` properties of the component's WKWebView.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = KumikoWebObserverIvars]
    #[name = "KumikoWebObserver"]
    struct KumikoWebObserver;

    unsafe impl NSObjectProtocol for KumikoWebObserver {}

    impl KumikoWebObserver {
        #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
        fn observe_value(
            &self,
            key_path: Option<&NSString>,
            object: Option<&AnyObject>,
            change: Option<&AnyObject>,
            context: *mut c_void,
        ) {
            if context != kumiko_kvo_context() {
                // SAFETY: unrecognized KVO contexts belong to the superclass,
                // as documented for old-style key-value observation.
                unsafe {
                    let _: () = msg_send![
                        super(self),
                        observeValueForKeyPath: key_path,
                        ofObject: object,
                        change: change,
                        context: context
                    ];
                }
                return;
            }
            let Some(web) = object else { return };
            let Some(handler) = self.ivars().handler.load() else {
                return;
            };
            if key_path.map(|path| path.to_string()).as_deref() == Some("estimatedProgress") {
                handler.emit_progress(web);
            } else {
                handler.emit_navigation_state(web, web_loading(web));
            }
        }
    }
);

impl KumikoWebObserver {
    fn new(mtm: MainThreadMarker, handler: &Retained<KumikoWebHandler>) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(KumikoWebObserverIvars {
            handler: Weak::from(handler),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

/// The failing URL in an NSError's userInfo. Foundation usually stores an
/// NSURL under NSURLErrorFailingURLErrorKey, but older producers can store
/// the URL string under the same key.
fn error_failing_url(error: &AnyObject) -> Option<String> {
    // SAFETY: NSError/NSDictionary/NSURL getters, sent dynamically because the
    // error arrives as the delegate method's object type.
    unsafe {
        let info: Option<Retained<AnyObject>> = msg_send![error, userInfo];
        let value: Option<Retained<AnyObject>> = msg_send![
            &*info?,
            objectForKey: NSURLErrorFailingURLErrorKey
        ];
        let value = value?;
        if let Some(url_class) = class(c"NSURL") {
            let is_url: Bool = msg_send![&*value, isKindOfClass: url_class];
            if is_url.as_bool() {
                let absolute: Option<Retained<NSString>> = msg_send![&*value, absoluteString];
                if let Some(absolute) = absolute {
                    return Some(absolute.to_string());
                }
            }
        }
        let text = describe(&value);
        (!text.is_empty()).then_some(text)
    }
}

/// The identity of a native object (a navigation) in a map.
fn download_key(object: &AnyObject) -> usize {
    object as *const AnyObject as usize
}

/// `(scheme, url)` when this response belongs to the main frame.
fn main_frame_response_target(response: &AnyObject) -> Option<(String, String)> {
    // SAFETY: WKNavigationResponse.isForMainFrame/response and
    // NSURLResponse/NSURL's documented properties.
    unsafe {
        let main: Bool = msg_send![response, isForMainFrame];
        if !main.as_bool() {
            return None;
        }
        let inner: Retained<AnyObject> = msg_send![response, response];
        let url: Option<Retained<NSURL>> = msg_send![&inner, URL];
        let url = url?;
        let scheme = url.scheme()?.to_string().to_lowercase();
        let absolute = url.absoluteString()?.to_string();
        Some((scheme, absolute))
    }
}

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

    fn run_command(&mut self, name: &str, args: &JsonValue) {
        if matches!(name, "evaluate" | "cancelEvaluate") {
            self.run_evaluation_command(name, args);
            return;
        }
        if name == "vaultSaveResponse" {
            let id = args.get("id").and_then(|id| id.as_u64());
            let choice = args.get("choice").and_then(|choice| choice.as_str());
            if let (Some(id), Some(choice)) = (id, choice) {
                if !self.handler.ivars().vault.answer_save_response(id, choice) {
                    log::warn!(
                        "kumiko/webview: ignored vaultSaveResponse without a matching prompt"
                    );
                }
            } else {
                log::warn!("kumiko/webview: ignored invalid vaultSaveResponse command");
            }
            return;
        }
        if name == "vaultFill" {
            if let Some(web) = &self.web {
                self.handler.ivars().vault.fill(web);
            }
            return;
        }
        if name == "vaultFillResponse" {
            let id = args.get("id").and_then(|id| id.as_u64());
            let choice = args.get("choice").and_then(|choice| choice.as_str());
            if let (Some(id), Some(choice)) = (id, choice) {
                if !self.handler.ivars().vault.answer_fill_response(id, choice) {
                    log::warn!(
                        "kumiko/webview: ignored vaultFillResponse without a matching prompt"
                    );
                }
            } else {
                log::warn!("kumiko/webview: ignored invalid vaultFillResponse command");
            }
            return;
        }
        if name == "vaultStatus" {
            self.handler.ivars().vault.status(args);
            return;
        }
        if name == "vaultReset" {
            self.handler.ivars().vault.reset_origin(args);
            return;
        }
        if name == "notificationResult" {
            self.handler.ivars().notifications.finish_show(args);
            return;
        }
        if name == "closePopup" {
            let id = args
                .get("id")
                .and_then(|id| id.as_u64())
                .and_then(|id| usize::try_from(id).ok());
            if let Some(id) = id {
                if !popup::close(id) {
                    log::warn!("kumiko/webview: ignored closePopup for unknown popup {id}");
                }
            } else {
                log::warn!("kumiko/webview: ignored invalid closePopup command");
            }
            return;
        }
        if name == "answerPopupClose" {
            let id = args
                .get("id")
                .and_then(|id| id.as_u64())
                .and_then(|id| usize::try_from(id).ok());
            if let Some(id) = id {
                let leave = args
                    .get("leave")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false);
                if !popup::answer_close(id, leave) {
                    log::warn!(
                        "kumiko/webview: ignored answerPopupClose without a confirmation for popup {id}"
                    );
                }
            } else {
                log::warn!("kumiko/webview: ignored invalid answerPopupClose command");
            }
            return;
        }
        if name == "cancelDownload" {
            let id = args.get("id").and_then(|id| id.as_str());
            if let Some(id) = id {
                if !self.downloads.cancel(id) {
                    log::warn!("kumiko/webview: ignored cancelDownload for unknown download {id}");
                }
            } else {
                log::warn!("kumiko/webview: ignored invalid cancelDownload command");
            }
            return;
        }
        if name == "setContentBlocking" {
            if let Some(enabled) = args.get("enabled").and_then(|enabled| enabled.as_bool()) {
                self.props.content_blocking = enabled;
                self.apply_content_blocking();
            } else {
                log::warn!("kumiko/webview: ignored invalid setContentBlocking command");
            }
            return;
        }
        if name == "allowInsecure" {
            let host = args.get("host").and_then(|host| host.as_str());
            let port = match args.get("port") {
                None => Some(None),
                Some(port) => port
                    .as_u64()
                    .and_then(|port| u16::try_from(port).ok())
                    .filter(|port| *port != 0)
                    .map(Some),
            };
            if let (Some(host), Some(port)) = (host, port) {
                self.handler.allow_insecure(host, port);
            } else {
                log::warn!("kumiko/webview: ignored invalid allowInsecure command");
            }
            return;
        }
        if name == "forgetSitePermissions" {
            if let Some(origin) = args.get("origin").and_then(|origin| origin.as_str()) {
                self.handler.ivars().site_permissions.forget_origin(origin);
            } else {
                log::warn!("kumiko/webview: ignored invalid forgetSitePermissions command");
            }
            return;
        }
        let Some(web) = self.web.clone() else { return };
        if matches!(name, "reload" | "goBack" | "goForward" | "load") {
            self.evaluations.navigated();
        }
        match name {
            "reload" => {
                // SAFETY: WebKit's documented API.
                unsafe {
                    let _: Option<Retained<AnyObject>> = msg_send![&web, reload];
                }
            }
            "goBack" => {
                // SAFETY: WebKit's documented API.
                unsafe {
                    let _: Option<Retained<AnyObject>> = msg_send![&web, goBack];
                }
            }
            "goForward" => {
                // SAFETY: WebKit's documented API.
                unsafe {
                    let _: Option<Retained<AnyObject>> = msg_send![&web, goForward];
                }
            }
            "stopLoading" => {
                // SAFETY: WebKit's documented API.
                unsafe {
                    let _: () = msg_send![&web, stopLoading];
                }
            }
            "load" => {
                if let Some(src) = args.get("src").and_then(|src| src.as_str()) {
                    self.handler.mark_shell_file_load(src);
                    load_with_headers(&web, src, args.get("headers"));
                }
            }
            "beginCloseProbe" => {
                if let Some(token) = close_probe_token(args) {
                    self.handler.begin_close_guard(token);
                    let cx = self.cx.clone();
                    close_probe::run_probe(&web, move |verdict| {
                        emit_close_probe(&cx, token, verdict);
                    });
                } else {
                    log::warn!("kumiko/webview: ignored invalid beginCloseProbe command");
                }
            }
            "endCloseProbe" => {
                if let Some(token) = close_probe_token(args) {
                    self.handler.end_close_guard(token);
                } else {
                    log::warn!("kumiko/webview: ignored invalid endCloseProbe command");
                }
            }
            "startDownload" => start_download(&web, &self.downloads, args),
            "savePdf" => pdf::save_pdf(&web, &self.cx, self.props.download_directory.as_deref()),
            "injectJavaScript" => {
                if let Some(script) = args.get("script").and_then(|script| script.as_str()) {
                    evaluate_javascript(&web, script);
                }
            }
            "postMessage" => {
                if let Some(data) = args.get("data").and_then(|data| data.as_str()) {
                    let script = format!(
                        "window.dispatchEvent(new MessageEvent('message', {{ data: {} }}));",
                        js_string(data)
                    );
                    evaluate_javascript(&web, &script);
                }
            }
            "sendInput" => input::send_input(&web, args),
            _ => log::warn!("kumiko/webview: unknown command `{name}`"),
        }
    }

    fn run_evaluation_command(&mut self, name: &str, args: &JsonValue) {
        let id = args
            .get("id")
            .and_then(|id| id.as_u64())
            .and_then(|id| u32::try_from(id).ok());
        let Some(id) = id else { return };
        match name {
            "evaluate" => {
                if let Some(script) = args.get("script").and_then(|script| script.as_str()) {
                    self.evaluations
                        .start(id, script, self.props.java_script_enabled);
                }
            }
            "cancelEvaluate" => self.evaluations.cancel(id),
            _ => {}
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

/// Makes the configuration and web view of one component; `None` when a
/// WebKit class or object is missing. A prewarmed spare is reused when one is
/// available: user scripts and the script-message handler are per-component
/// state added through the shared user-content controller after creation,
/// while the spare's fixed configuration choices are the component's typical
/// ones.
fn make_web(
    handler: &KumikoWebHandler,
    observer: &KumikoWebObserver,
    incognito: bool,
) -> Option<(Retained<AnyObject>, Retained<AnyObject>)> {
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
                let config: Retained<AnyObject> = msg_send![class(c"WKWebViewConfiguration")?, new];
                prewarm::share_process_pool(&config);
                let preferences: Retained<AnyObject> = msg_send![&config, preferences];
                let _: () = msg_send![&preferences, setElementFullscreenEnabled: true];
                if incognito {
                    // WKWebsiteDataStore.h documents +nonPersistentDataStore:
                    // "no data will be written to the file system" and it is
                    // the documented store for implementing private browsing.
                    // If it is unavailable, creation must fail rather than
                    // silently become persistent.
                    let store: Option<Retained<AnyObject>> =
                        msg_send![class(c"WKWebsiteDataStore")?, nonPersistentDataStore];
                    let store = store?;
                    let _: () = msg_send![&config, setWebsiteDataStore: &*store];
                } else {
                    extensions::attach_to_configuration(&config);
                    // Made on first use; the WKWebView would otherwise. This is
                    // the default persistent store, left implicit as before.
                    let _: Option<Retained<AnyObject>> = msg_send![&config, websiteDataStore];
                }
                let _: Option<Retained<AnyObject>> = msg_send![&config, processPool];
                let alloc: Allocated<AnyObject> = msg_send![class(c"WKWebView")?, alloc];
                let web: Retained<AnyObject> = msg_send![
                    alloc,
                    initWithFrame: NSRect::ZERO,
                    configuration: &*config
                ];
                (config, web)
            };
            handler.ivars().prewarm_adopted.set(prewarm_adopted);
            let content: Retained<AnyObject> = msg_send![&config, userContentController];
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

/// Registers or removes old-style KVO for the WKWebView properties WebKit
/// documents as KVO-compliant and relevant here: `URL`, `title` and
/// `estimatedProgress`.
fn set_web_observation(web: &AnyObject, observer: &KumikoWebObserver, add: bool) {
    for key_path in ["URL", "title", "estimatedProgress"] {
        let key_path = NSString::from_str(key_path);
        // SAFETY: documented NSObject KVO registration. Removal uses the same
        // observer, key path and context as registration, before the webview
        // and observer are dropped.
        unsafe {
            if add {
                let _: () = msg_send![
                    web,
                    addObserver: observer,
                    forKeyPath: &*key_path,
                    options: NSKeyValueObservingOptions::New,
                    context: kumiko_kvo_context()
                ];
            } else {
                let _: () = msg_send![
                    web,
                    removeObserver: observer,
                    forKeyPath: &*key_path,
                    context: kumiko_kvo_context()
                ];
            }
        }
    }
}

/// The token of a close-probe command: a positive integer small enough to
/// survive the JSON number round trip exactly.
fn close_probe_token(args: &JsonValue) -> Option<u64> {
    let raw = args.get("token")?;
    if let Some(token) = raw.as_u64() {
        return (token > 0).then_some(token);
    }
    let float = raw.as_f64()?;
    (float.fract() == 0.0 && (1.0..9.0e15).contains(&float)).then_some(float as u64)
}

/// Emits the fixed-shape probe verdict. Nothing page-controlled crosses here:
/// a cancel boolean, clamped counts, or a fixed error kind.
fn emit_close_probe(cx: &ComponentContext, token: u64, verdict: close_probe::ProbeVerdict) {
    match verdict {
        close_probe::ProbeVerdict::Result {
            cancel,
            frames_probed,
            inaccessible_frames,
            errors,
        } => cx.emit(
            "closeProbe",
            json!({
                "token": token,
                "result": {
                    "cancel": cancel,
                    "framesProbed": frames_probed,
                    "inaccessibleFrames": inaccessible_frames,
                    "errors": errors,
                },
            }),
        ),
        close_probe::ProbeVerdict::Unsupported => cx.emit(
            "closeProbe",
            json!({ "token": token, "error": "unsupported" }),
        ),
        close_probe::ProbeVerdict::Invalid => {
            cx.emit("closeProbe", json!({ "token": token, "error": "invalid" }))
        }
        close_probe::ProbeVerdict::Native => {
            cx.emit("closeProbe", json!({ "token": token, "error": "native" }))
        }
    }
}

/// Starts an explicit download for a context-menu URL. Only http(s) requests
/// are accepted here too; the TS menu is page-triggered input, not a trust
/// boundary. WebKit delivers the transfer through the same download delegate
/// as navigation downloads.
fn start_download(web: &AnyObject, downloads: &Rc<Downloads>, args: &JsonValue) {
    let Some(raw) = args.get("url").and_then(|url| url.as_str()) else {
        log::warn!("kumiko/webview: ignored invalid startDownload command");
        return;
    };
    let Some(url) = NSURL::URLWithString(&NSString::from_str(raw)) else {
        log::warn!("kumiko/webview: ignored unparseable startDownload URL");
        return;
    };
    let scheme = url.scheme().map(|scheme| scheme.to_string().to_lowercase());
    if !matches!(scheme.as_deref(), Some("http") | Some("https")) {
        log::warn!("kumiko/webview: ignored startDownload for a non-web URL");
        return;
    }
    let Some(cls) = class(c"NSMutableURLRequest") else {
        return;
    };
    // SAFETY: Foundation's documented NSMutableURLRequest and WebKit's
    // documented startDownloadUsingRequest:completionHandler: (macOS 11.3+).
    unsafe {
        let request: Retained<AnyObject> = msg_send![cls, requestWithURL: &*url];
        let downloads = downloads.clone();
        let done = block2::RcBlock::new(move |download: *mut AnyObject| {
            if !download.is_null() {
                // SAFETY: WebKit's completion supplies a live WKDownload.
                downloads.adopt(&*download);
            }
        });
        let _: () = msg_send![
            web,
            startDownloadUsingRequest: &*request,
            completionHandler: &*done
        ];
    }
}

fn evaluate_javascript(web: &AnyObject, script: &str) {
    // SAFETY: WebKit's documented API; no result is needed.
    unsafe {
        let _: () = msg_send![
            web,
            evaluateJavaScript: &*NSString::from_str(script),
            completionHandler: std::ptr::null::<AnyObject>()
        ];
    }
}

/// Loads `src`, giving a local file access only to its own folder, as the
/// built-in web view does.
fn load_url(web: &AnyObject, src: &str) {
    let url = NSURL::URLWithString(&NSString::from_str(src));
    let dir = file_read_scope(src);
    let scope =
        dir.and_then(|dir| NSURL::URLWithString(&NSString::from_str(&format!("file://{dir}"))));
    // SAFETY: Foundation's and WebKit's documented API.
    unsafe {
        if let (Some(url), Some(scope), Some(_)) = (&url, scope, dir) {
            let _: Option<Retained<AnyObject>> = msg_send![
                web,
                loadFileURL: &**url,
                allowingReadAccessToURL: &*scope
            ];
        } else if let (Some(url), Some(cls)) = (url, class(c"NSURLRequest")) {
            let request: Retained<AnyObject> = msg_send![cls, requestWithURL: &*url];
            let _: Option<Retained<AnyObject>> = msg_send![web, loadRequest: &*request];
        }
    }
}

/// `load()`: the page's request with the app's headers. Only this request
/// carries them; WebKit makes later requests itself.
fn load_with_headers(web: &AnyObject, src: &str, headers: Option<&JsonValue>) {
    if file_read_scope(src).is_some() {
        load_url(web, src);
        return;
    }
    let (Some(url), Some(cls)) = (
        NSURL::URLWithString(&NSString::from_str(src)),
        class(c"NSMutableURLRequest"),
    ) else {
        return;
    };
    // SAFETY: Foundation's and WebKit's documented API.
    unsafe {
        let request: Retained<AnyObject> = msg_send![cls, requestWithURL: &*url];
        if let Some(headers) = headers.and_then(|headers| headers.as_object()) {
            for (name, value) in headers {
                if let Some(value) = value.as_str() {
                    let _: () = msg_send![
                        &request,
                        setValue: &*NSString::from_str(value),
                        forHTTPHeaderField: &*NSString::from_str(name)
                    ];
                }
            }
        }
        let _: Option<Retained<AnyObject>> = msg_send![web, loadRequest: &*request];
    }
}

/// The component object nsh hosts for one `kumiko/webview` element.
pub struct KumikoWebView {
    container: Retained<NSView>,
    state: Rc<RefCell<WebState>>,
}

impl Drop for KumikoWebView {
    fn drop(&mut self) {
        // `WebState` is shared through `Rc` with asynchronous initialization
        // and WebKit-owned helper objects, so neither this component drop nor
        // `WebState::drop` is a reliable browser-close boundary; the browserClose
        // command is authoritative. This is only a backstop against leaking a registration
        // if native ownership eventually does destroy the component first.
        if let Ok(mut state) = self.state.try_borrow_mut()
            && let Some(tab) = state.extension_tab.take()
        {
            extensions::unregister_tab(&tab);
        }
    }
}

impl KumikoWebView {
    pub fn new(cx: ComponentContext) -> Self {
        let mtm =
            MainThreadMarker::new().expect("native component factory runs on the main thread");
        let container = NSView::new(mtm);
        let evaluations = evaluations_for(&cx);
        let downloads = Downloads::new(mtm, cx.clone());
        let handler =
            KumikoWebHandler::new(mtm, cx.clone(), evaluations.clone(), downloads.clone());
        let observer = KumikoWebObserver::new(mtm, &handler);
        let state = Rc::new(RefCell::new(WebState {
            container: container.clone(),
            cx,
            evaluations,
            handler,
            observer,
            downloads,
            config: None,
            web: None,
            extension_tab: None,
            browser_closed: false,
            props: Props::default(),
            init_started: false,
            unavailable: false,
            pending_commands: Vec::new(),
            content_rule_lists_attached: Vec::new(),
        }));
        schedule_initialize(&state, mtm);
        Self { container, state }
    }
}

/// The evaluation engine is shared with the platform web view; its internal
/// reply payload is translated into this component's `evaluate` event.
fn evaluations_for(cx: &ComponentContext) -> Rc<Evaluations> {
    let cx = cx.clone();
    Evaluations::new(
        0,
        Box::new(move |_id, _kind, payload| {
            let EventPayload::Map(fields) = payload else {
                return;
            };
            let mut id = None;
            let mut data = None;
            for (name, value) in fields {
                match (name, value) {
                    ("id", PayloadValue::Number(n)) => id = Some(n),
                    ("data", PayloadValue::Str(s)) => data = Some(s),
                    _ => {}
                }
            }
            if let (Some(id), Some(data)) = (id, data) {
                cx.emit("evaluate", json!({ "id": id, "data": data }));
            }
        }),
    )
}

fn schedule_initialize(state: &Rc<RefCell<WebState>>, mtm: MainThreadMarker) {
    let weak = Rc::downgrade(state);
    let pending = dispatch2::MainThreadBound::new(weak, mtm);
    dispatch2::DispatchQueue::main().exec_async(move || {
        let mtm = MainThreadMarker::new().expect("main queue");
        let weak = pending.into_inner(mtm);
        let Some(state) = weak.upgrade() else { return };
        if let Ok(mut borrowed) = state.try_borrow_mut() {
            if content_blocking::resolved() {
                borrowed.initialize();
            } else {
                // The first navigation must not race rule-list preparation.
                // Preparation is local and tiny, but asynchronous because the
                // documented store API is completion-block based; creation
                // resumes whether compilation succeeds or degrades to None.
                let waiting = weak.clone();
                drop(borrowed);
                content_blocking::with_ready(move || {
                    let Some(state) = waiting.upgrade() else {
                        return;
                    };
                    if let Some(mtm) = MainThreadMarker::new() {
                        // Preparation finishes on the main runloop. Requeue rather
                        // than borrowing inline: a nested completion delivered while
                        // this state is borrowed must not drop initialization.
                        schedule_initialize(&state, mtm);
                    }
                });
            }
        }
    });
}

fn prop_string(value: Option<&JsonValue>) -> Option<String> {
    value.and_then(|value| value.as_str()).map(str::to_owned)
}

fn prop_bool(value: Option<&JsonValue>, default: bool) -> bool {
    value.and_then(|value| value.as_bool()).unwrap_or(default)
}

fn prop_f64(value: Option<&JsonValue>, default: f64) -> f64 {
    value.and_then(|value| value.as_f64()).unwrap_or(default)
}

impl NativeComponent for KumikoWebView {
    fn view(&self) -> Retained<NSView> {
        self.container.clone()
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        let mut state = self.state.borrow_mut();
        match name {
            "src" => {
                state.props.src = prop_string(value);
                if state.web.is_some() {
                    state.load_prop_source();
                }
            }
            "injectedJavaScript" => {
                state.props.injected_java_script = prop_string(value);
                if state.web.is_some() {
                    state.install_user_scripts();
                    state.load_prop_source();
                }
            }
            "injectedJavaScriptBeforeContentLoaded" => {
                state.props.injected_java_script_before = prop_string(value);
                if state.web.is_some() {
                    state.install_user_scripts();
                    state.load_prop_source();
                }
            }
            "userAgent" => {
                state.props.user_agent = prop_string(value);
                state.apply_user_agent();
            }
            "javaScriptEnabled" => {
                state.props.java_script_enabled = prop_bool(value, true);
                state.apply_java_script_enabled();
            }
            "allowsBackForwardNavigationGestures" => {
                state.props.back_forward_gestures = prop_bool(value, false);
                state.apply_back_forward_gestures();
            }
            "pageZoom" => {
                state.props.page_zoom = prop_f64(value, 1.0).clamp(0.5, 2.0);
                state.apply_page_zoom();
            }
            "incognito" => {
                let incognito = prop_bool(value, false);
                if state.init_started {
                    if incognito != state.props.incognito {
                        log::warn!(
                            "kumiko/webview: ignored incognito change after webview creation"
                        );
                    }
                } else {
                    state.props.incognito = incognito;
                    state
                        .handler
                        .ivars()
                        .site_permissions
                        .set_incognito(incognito);
                    state.handler.ivars().vault.set_incognito(incognito);
                }
            }
            "sitePermissions" => {
                state
                    .handler
                    .ivars()
                    .site_permissions
                    .replace_persistent(value);
            }
            "contentBlocking" => {
                state.props.content_blocking = prop_bool(value, true);
                state.apply_content_blocking();
            }
            "browserActive" => {
                let active = prop_bool(value, false);
                state.props.browser_active = active;
                if let Some(tab) = state.extension_tab.clone() {
                    extensions::set_tab_active(&tab, active);
                }
            }
            "browserOrder" => {
                let order = prop_f64(value, f64::INFINITY);
                state.props.browser_order = order;
                if let Some(tab) = state.extension_tab.clone() {
                    extensions::set_tab_order(&tab, order);
                }
            }
            "html" => {
                state.props.html = prop_string(value);
                // Setting HTML loads it immediately. Removing it intentionally
                // does not navigate back to `src`: the TS owner controls that
                // transition with an explicit load, otherwise an error page
                // retry could race or reload a stale src prop.
                if state.web.is_some() && state.props.html.is_some() {
                    state.load_prop_source();
                }
            }
            "baseUrl" => {
                state.props.base_url = prop_string(value);
                if state.web.is_some() && state.props.html.is_some() {
                    state.load_prop_source();
                }
            }
            "downloadDirectory" => {
                state.props.download_directory = prop_string(value);
                state
                    .downloads
                    .set_data_dir(state.props.download_directory.as_deref());
            }
            _ => {}
        }
    }

    fn command(&mut self, name: &str, args: &JsonValue) {
        let mut state = self.state.borrow_mut();
        if name == "browserClose" {
            state.close_browser_tab();
            return;
        }
        if state.web.is_none() && !state.unavailable {
            state.pending_commands.push((name.to_owned(), args.clone()));
            return;
        }
        state.run_command(name, args);
    }
}
