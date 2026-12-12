//! The `kumiko/webview` native component: a WKWebView hosted as a registered
//! native component, with the parts of nsh's web view the browser shell uses.

use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    ffi::CStr,
    rc::Rc,
    sync::OnceLock,
};

mod dialogs;
mod downloads;
mod input;

use downloads::Downloads;

use nsh_core::{EventPayload, JsonValue, PayloadValue, element::codes};
use nsh_platform_apple::web_evaluation::Evaluations;
use nsh_platform_macos::{ComponentContext, NativeComponent};
use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::{Allocated, Retained, Weak},
    runtime::{AnyClass, AnyObject, Bool},
};
use objc2_app_kit::{NSAutoresizingMaskOptions, NSEventModifierFlags, NSView};
use objc2_foundation::{
    NSObject, NSObjectProtocol, NSRect, NSString, NSURL, NSURLErrorFailingURLErrorKey,
};
use serde_json::json;

/// Lets pages talk to the app: `window.nsh.postMessage(data)`.
const BRIDGE: &str = "window.nsh = window.nsh || { postMessage: function (data) { window.webkit.messageHandlers.nsh.postMessage(String(data)); } };";

/// A system framework loaded on first use (`dlopen`), so apps that never
/// show a web view do not pay for it. WebKit is loaded on the main thread:
/// loading it on a background queue was seen never to return.
struct Framework {
    path: &'static CStr,
    loaded: OnceLock<bool>,
}

impl Framework {
    const fn new(path: &'static CStr) -> Self {
        Self {
            path,
            loaded: OnceLock::new(),
        }
    }

    fn get(&self) -> bool {
        *self.loaded.get_or_init(|| {
            // SAFETY: loads a system framework; the handle is never closed.
            let loaded = !unsafe { libc::dlopen(self.path.as_ptr(), libc::RTLD_LAZY) }.is_null();
            if !loaded {
                log::error!("cannot load {}", self.path.to_string_lossy());
            }
            loaded
        })
    }
}

static WEBKIT: Framework = Framework::new(c"/System/Library/Frameworks/WebKit.framework/WebKit");

fn webkit() -> bool {
    WEBKIT.get()
}

fn class(name: &CStr) -> Option<&'static AnyClass> {
    AnyClass::get(name)
}

/// `object` as the AppKit view it is.
///
/// # Safety
///
/// `object` must be an `NSView`.
unsafe fn as_view(object: &AnyObject) -> &NSView {
    // SAFETY: the caller's guarantee.
    unsafe { &*(object as *const AnyObject as *const NSView) }
}

fn describe(object: &AnyObject) -> String {
    // SAFETY: every NSObject has a description.
    let description: Retained<NSString> = unsafe { msg_send![object, description] };
    description.to_string()
}

/// The current absolute URL of a WKWebView, or an empty string.
fn web_url(web: &AnyObject) -> String {
    // SAFETY: WKWebView's documented URL getter.
    let url: Option<Retained<NSURL>> = unsafe { msg_send![web, URL] };
    url.and_then(|u| u.absoluteString())
        .map(|s| s.to_string())
        .unwrap_or_default()
}

/// Whether WebKit still considers the webview's main navigation in flight.
fn web_loading(web: &AnyObject) -> bool {
    // SAFETY: WKWebView's documented isLoading getter.
    let loading: Bool = unsafe { msg_send![web, isLoading] };
    loading.as_bool()
}

/// `{ url, title, loading, canGoBack, canGoForward }` of a WKWebView.
fn navigation_state(web: &AnyObject, loading: bool) -> JsonValue {
    // SAFETY: WKWebView getters.
    let (title, back, forward) = unsafe {
        let title: Option<Retained<NSString>> = msg_send![web, title];
        let back: Bool = msg_send![web, canGoBack];
        let forward: Bool = msg_send![web, canGoForward];
        (title, back.as_bool(), forward.as_bool())
    };
    json!({
        "url": web_url(web),
        "title": title.map(|t| t.to_string()).unwrap_or_default(),
        "loading": loading,
        "canGoBack": back,
        "canGoForward": forward,
    })
}

struct KumikoWebIvars {
    cx: ComponentContext,
    evaluations: Rc<Evaluations>,
    downloads: Rc<Downloads>,
    /// Media capture answers the user gave this session, by origin host and
    /// WKMediaCaptureType.
    media_memory: Rc<RefCell<HashMap<(String, isize), bool>>>,
    navigation: Cell<Option<usize>>,
    /// Response policies that converted a navigation into a download.
    downloading: RefCell<HashSet<usize>>,
}

define_class!(
    /// Navigation delegate and script message handler of one web view.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = KumikoWebIvars]
    #[name = "KumikoWebHandler"]
    struct KumikoWebHandler;

    unsafe impl NSObjectProtocol for KumikoWebHandler {}

    impl KumikoWebHandler {
        #[unsafe(method(userContentController:didReceiveScriptMessage:))]
        fn did_receive_message(&self, _controller: &AnyObject, message: &AnyObject) {
            // SAFETY: `body` of a WKScriptMessage.
            let body: Option<Retained<AnyObject>> = unsafe { msg_send![message, body] };
            let data = body.map(|b| describe(&b)).unwrap_or_default();
            self.ivars().cx.emit("message", json!({ "data": data }));
        }

        /// Downloads and new-window navigations are native decisions; ordinary
        /// same-frame navigations stay allowed.
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        fn decide_policy(
            &self,
            _web: &AnyObject,
            action: &AnyObject,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            // SAFETY: WebKit's documented API (WKNavigationAction).
            let (new_window, url, scheme, navigation_type, modifiers) = unsafe {
                let frame: Option<Retained<AnyObject>> = msg_send![action, targetFrame];
                let request: Retained<AnyObject> = msg_send![action, request];
                let url: Option<Retained<NSURL>> = msg_send![&request, URL];
                let scheme = url
                    .as_ref()
                    .and_then(|u| u.scheme())
                    .map(|s| s.to_string().to_lowercase())
                    .unwrap_or_default();
                let flags: NSEventModifierFlags = msg_send![action, modifierFlags];
                let navigation_type: isize = msg_send![action, navigationType];
                (
                    frame.is_none(),
                    url.and_then(|u| u.absoluteString())
                        .map(|s| s.to_string())
                        .unwrap_or_default(),
                    scheme,
                    navigation_type,
                    flags,
                )
            };
            let open_in_new_tab = |cx: &ComponentContext| {
                cx.emit(
                    "openInNewTab",
                    json!({
                        "url": url,
                        "modifiers": {
                            "command": modifiers.contains(NSEventModifierFlags::Command),
                            "shift": modifiers.contains(NSEventModifierFlags::Shift),
                            "option": modifiers.contains(NSEventModifierFlags::Option),
                            "control": modifiers.contains(NSEventModifierFlags::Control),
                        },
                    }),
                );
            };
            if !scheme.is_empty()
                && !matches!(scheme.as_str(), "http" | "https" | "about" | "data" | "blob" | "file")
            {
                self.ivars().cx.emit("externalNavigation", json!({ "url": url }));
                // WKNavigationActionPolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            let download = nsh_platform_apple::web_download::should_download(action);
            if download {
                // A download attribute wins over the link's target, as it did
                // when the script bridge stepped aside for the built-in flow.
                // WKNavigationActionPolicyDownload = 2.
                decide.call((2isize,));
                return;
            }
            if new_window {
                open_in_new_tab(&self.ivars().cx);
                // WKNavigationActionPolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            // WKNavigationTypeLinkActivated = 0. WKWebView reports a
            // command-click on a same-frame link as an ordinary same-frame
            // navigation with the command modifier rather than as a
            // target-frameless new-window navigation.
            if navigation_type == 0
                && modifiers.contains(NSEventModifierFlags::Command)
                && matches!(scheme.as_str(), "http" | "https")
            {
                open_in_new_tab(&self.ivars().cx);
                decide.call((0isize,));
                return;
            }
            // WKNavigationActionPolicyAllow = 1.
            decide.call((1isize,));
        }

        /// The page's `getUserMedia` asks the user. Answers are remembered for
        /// this web view's lifetime so one page cannot prompt in a loop.
        #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
        fn media_capture(
            &self,
            web: &AnyObject,
            origin: &AnyObject,
            _frame: &AnyObject,
            kind: isize,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            // SAFETY: WKSecurityOrigin's documented `host` property.
            let host: Option<Retained<NSString>> = unsafe { msg_send![origin, host] };
            let host = host.map(|host| host.to_string()).unwrap_or_default();
            if let Some(granted) = self.ivars().media_memory.borrow().get(&(host.clone(), kind)) {
                // WKPermissionDecisionGrant = 1, Deny = 2.
                decide.call((if *granted { 1 } else { 2 },));
                return;
            }
            dialogs::media_permission(
                web,
                &host,
                kind,
                decide,
                self.ivars().media_memory.clone(),
            );
        }

        /// `<input type="file">`: the open panel, the files the user chose
        /// to the page. Without this method WebKit shows nothing.
        #[unsafe(method(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:))]
        fn run_open_panel(
            &self,
            _web: &AnyObject,
            parameters: &AnyObject,
            _frame: &AnyObject,
            complete: &block2::Block<dyn Fn(*mut objc2_foundation::NSArray<NSURL>)>,
        ) {
            // SAFETY: WebKit's documented WKOpenPanelParameters.
            let (multiple, folders) = unsafe {
                let multiple: Bool = msg_send![parameters, allowsMultipleSelection];
                let folders: Bool = msg_send![parameters, allowsDirectories];
                (multiple.as_bool(), folders.as_bool())
            };
            dialogs::open_panel(multiple, folders, complete);
        }

        /// `alert()`: a sheet on the web view's window when there is one.
        #[unsafe(method(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn java_script_alert(
            &self,
            web: &AnyObject,
            message: &NSString,
            _frame: &AnyObject,
            complete: &block2::Block<dyn Fn()>,
        ) {
            dialogs::java_script_alert(web, &message.to_string(), complete);
        }

        /// `confirm()`: a sheet whose answer is true only for OK.
        #[unsafe(method(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn java_script_confirm(
            &self,
            web: &AnyObject,
            message: &NSString,
            _frame: &AnyObject,
            complete: &block2::Block<dyn Fn(Bool)>,
        ) {
            dialogs::java_script_confirm(web, &message.to_string(), complete);
        }

        /// `prompt()`: a sheet with a text field; cancel answers `nil`.
        #[unsafe(method(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:))]
        fn java_script_prompt(
            &self,
            web: &AnyObject,
            prompt: &NSString,
            default_text: Option<&NSString>,
            _frame: &AnyObject,
            complete: &block2::Block<dyn Fn(*mut NSString)>,
        ) {
            dialogs::java_script_prompt(
                web,
                &prompt.to_string(),
                &default_text.map(|text| text.to_string()).unwrap_or_default(),
                complete,
            );
        }

        /// `window.open` gets no native popup window: the browser shell decides
        /// what to do with the URL. Returning nil creates no web view.
        #[unsafe(method(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        fn create_web_view(
            &self,
            _web: &AnyObject,
            _config: &AnyObject,
            action: &AnyObject,
            _features: &AnyObject,
        ) -> *mut AnyObject {
            // SAFETY: WKNavigationAction's and NSURLRequest's documented API.
            let url = unsafe {
                let request: Retained<AnyObject> = msg_send![action, request];
                let url: Option<Retained<NSURL>> = msg_send![&request, URL];
                url.and_then(|u| u.absoluteString())
                    .map(|s| s.to_string())
                    .unwrap_or_default()
            };
            self.ivars().cx.emit("popup", json!({ "url": url }));
            std::ptr::null_mut()
        }

        /// What the page cannot show, or the server sends as an attachment,
        /// becomes a WebKit download.
        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        fn decide_response(
            &self,
            _web: &AnyObject,
            response: &AnyObject,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            let download = nsh_platform_apple::web_download::is_download(response);
            if download && let Some(navigation) = self.ivars().navigation.get() {
                self.ivars().downloading.borrow_mut().insert(navigation);
            }
            // SAFETY: WKNavigationResponse's documented MIME support flag.
            let shows: Bool = unsafe { msg_send![response, canShowMIMEType] };
            // WKNavigationResponsePolicyCancel = 0, Allow = 1, Download = 2.
            decide.call((if download { 2 } else { shows.as_bool() as isize },));
        }

        #[unsafe(method(webView:navigationAction:didBecomeDownload:))]
        fn action_download(&self, _web: &AnyObject, _action: &AnyObject, download: &AnyObject) {
            self.ivars().downloads.adopt(download);
        }

        #[unsafe(method(webView:navigationResponse:didBecomeDownload:))]
        fn response_download(
            &self,
            _web: &AnyObject,
            _response: &AnyObject,
            download: &AnyObject,
        ) {
            self.ivars().downloads.adopt(download);
        }

        #[unsafe(method(webView:didStartProvisionalNavigation:))]
        fn did_start(&self, web: &AnyObject, navigation: Option<&AnyObject>) {
            self.ivars().evaluations.navigated();
            self.ivars().navigation.set(navigation.map(download_key));
            self.ivars().cx.emit("loadStart", navigation_state(web, true));
            self.ivars()
                .cx
                .emit("navigationStateChange", navigation_state(web, true));
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn process_terminated(&self, _web: &AnyObject) {
            self.ivars().evaluations.process_terminated();
            self.ivars().cx.emit(
                "error",
                json!({
                    "message": "The web content process terminated",
                    "code": codes::WEBVIEW_TERMINATED,
                }),
            );
        }

        #[unsafe(method(webView:didFinishNavigation:))]
        fn did_finish(&self, web: &AnyObject, navigation: Option<&AnyObject>) {
            if let Some(navigation) = navigation {
                self.ivars().downloading.borrow_mut().remove(&download_key(navigation));
            }
            self.ivars().cx.emit("load", navigation_state(web, false));
            self.ivars()
                .cx
                .emit("navigationStateChange", navigation_state(web, false));
        }

        /// WebKit has no public `webView:didSameDocumentNavigation:` selector;
        /// its navigation client checks for this private delegate selector
        /// with `respondsToSelector:` instead. It covers pushState,
        /// replaceState, fragment jumps and same-document history traversal.
        #[unsafe(method(_webView:navigation:didSameDocumentNavigation:))]
        fn did_same_document(&self, web: &AnyObject, _navigation: &AnyObject, _kind: isize) {
            let url = web_url(web);
            let loading = web_loading(web);
            self.ivars()
                .cx
                .emit("navigationStateChange", navigation_state(web, loading));
            // WKWebView's own `title` often still names the previous document
            // when this delegate callback runs inside the pushState task. The
            // DOM title is authoritative, so read it asynchronously and emit
            // the corrected state if the webview has not moved on meanwhile.
            let weak = Weak::from(web);
            let cx = self.ivars().cx.clone();
            let done = block2::RcBlock::new(
                move |result: *mut AnyObject, error: *mut AnyObject| {
                    if !error.is_null() {
                        return;
                    }
                    let Some(web) = weak.load() else { return };
                    if web_url(&web) != url {
                        return;
                    }
                    // SAFETY: WebKit lends its result for this callback.
                    let title = unsafe { result.as_ref() }
                        .and_then(|value| value.downcast_ref::<NSString>())
                        .map(|value| value.to_string());
                    let Some(title) = title else { return };
                    let mut state = navigation_state(&web, web_loading(&web));
                    if let Some(object) = state.as_object_mut() {
                        object.insert("title".to_owned(), JsonValue::String(title));
                    }
                    cx.emit("navigationStateChange", state);
                },
            );
            // SAFETY: WebKit copies the completion block and calls it on the
            // main thread. The block holds the webview weakly.
            unsafe {
                let _: () = msg_send![
                    web,
                    evaluateJavaScript: &*NSString::from_str("document.title"),
                    completionHandler: &*done
                ];
            }
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn did_fail(
            &self,
            web: &AnyObject,
            navigation: Option<&AnyObject>,
            error: &AnyObject,
        ) {
            self.failed(web, navigation, error, false);
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn did_fail_provisional(
            &self,
            web: &AnyObject,
            navigation: Option<&AnyObject>,
            error: &AnyObject,
        ) {
            self.failed(web, navigation, error, true);
        }
    }
);

impl KumikoWebHandler {
    fn new(
        mtm: MainThreadMarker,
        cx: ComponentContext,
        evaluations: Rc<Evaluations>,
        downloads: Rc<Downloads>,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(KumikoWebIvars {
            cx,
            evaluations,
            downloads,
            media_memory: Rc::new(RefCell::new(HashMap::new())),
            navigation: Cell::new(None),
            downloading: RefCell::new(HashSet::new()),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }

    fn failed(
        &self,
        web: &AnyObject,
        navigation: Option<&AnyObject>,
        error: &AnyObject,
        provisional: bool,
    ) {
        let downloading = navigation.is_some_and(|navigation| {
            self.ivars()
                .downloading
                .borrow_mut()
                .remove(&download_key(navigation))
        });
        // SAFETY: NSError's documented domain and code. WebKit reports 102
        // for a navigation deliberately converted into a download.
        let (domain, code): (Retained<NSString>, isize) =
            unsafe { (msg_send![error, domain], msg_send![error, code]) };
        let domain = domain.to_string();
        if downloading && domain == "WebKitErrorDomain" && code == 102 {
            return;
        }
        // NSURLErrorCancelled is routine browser traffic: loading a new URL
        // cancels the in-flight navigation it replaces. It is not a failure
        // the user needs to see.
        if domain == "NSURLErrorDomain" && code == -999 {
            return;
        }
        // SAFETY: `localizedDescription` of an NSError.
        let message: Retained<NSString> = unsafe { msg_send![error, localizedDescription] };
        let url = error_failing_url(error).unwrap_or_else(|| web_url(web));
        self.ivars().cx.emit(
            "error",
            json!({
                "message": message.to_string(),
                "domain": domain,
                "nsError": code,
                "url": url,
                "provisional": provisional,
            }),
        );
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
        }
    }
}

/// The native object graph of one `kumiko/webview`.
struct WebState {
    container: Retained<NSView>,
    cx: ComponentContext,
    evaluations: Rc<Evaluations>,
    handler: Retained<KumikoWebHandler>,
    downloads: Rc<Downloads>,
    config: Option<Retained<AnyObject>>,
    web: Option<Retained<AnyObject>>,
    props: Props,
    init_started: bool,
    unavailable: bool,
    pending_commands: Vec<(String, JsonValue)>,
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
        let Some((config, web)) = make_web(&self.handler) else {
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
        self.config = Some(config);
        self.web = Some(web);
        self.apply_all();
        let pending = std::mem::take(&mut self.pending_commands);
        for (name, args) in pending {
            self.run_command(&name, &args);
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
        self.install_user_scripts();
        self.apply_user_agent();
        self.apply_java_script_enabled();
        self.apply_back_forward_gestures();
        self.apply_page_zoom();
        self.load_prop_source();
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
        load_url(web, src);
    }

    fn load_html(&mut self, html: &str) {
        let Some(web) = &self.web else { return };
        self.evaluations.navigated();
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
                    load_with_headers(&web, src, args.get("headers"));
                }
            }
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
        self.evaluations.dispose();
        self.downloads.cancel_all();
        // SAFETY: breaks the cycle web view → configuration → content
        // controller → handler and stops the page.
        unsafe {
            if let Some(web) = &self.web {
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
/// WebKit class or object is missing.
fn make_web(handler: &KumikoWebHandler) -> Option<(Retained<AnyObject>, Retained<AnyObject>)> {
    // SAFETY: WebKit's documented API, sent dynamically after WebKit is loaded.
    unsafe {
        (|| {
            let config: Retained<AnyObject> = msg_send![class(c"WKWebViewConfiguration")?, new];
            let preferences: Retained<AnyObject> = msg_send![&config, preferences];
            let _: () = msg_send![&preferences, setElementFullscreenEnabled: true];
            // Made on first use; the WKWebView would otherwise.
            let _: Option<Retained<AnyObject>> = msg_send![&config, websiteDataStore];
            let _: Option<Retained<AnyObject>> = msg_send![&config, processPool];
            let content: Retained<AnyObject> = msg_send![&config, userContentController];
            let _: () = msg_send![
                &content,
                addScriptMessageHandler: &**handler,
                name: &*NSString::from_str("nsh")
            ];
            let alloc: Allocated<AnyObject> = msg_send![class(c"WKWebView")?, alloc];
            let web: Retained<AnyObject> = msg_send![
                alloc,
                initWithFrame: NSRect::ZERO,
                configuration: &*config
            ];
            let _: () = msg_send![&web, setNavigationDelegate: &**handler];
            let _: () = msg_send![&web, setUIDelegate: &**handler];
            // Transparent by default: a page without a background shows the
            // view behind it, the way the node's background expects.
            let no: Retained<AnyObject> = msg_send![class(c"NSNumber")?, numberWithBool: false];
            let _: () = msg_send![
                &web,
                setValue: &*no,
                forKey: &*NSString::from_str("drawsBackground")
            ];
            Some((config, web))
        })()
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

/// The path of a local `file://` URL, without query or fragment: `None`
/// for any other URL and for a file on another host.
fn local_file_path(url: &str) -> Option<&str> {
    const SCHEME: &str = "file://";
    if !url
        .get(..SCHEME.len())
        .is_some_and(|s| s.eq_ignore_ascii_case(SCHEME))
    {
        return None;
    }
    let rest = &url[SCHEME.len()..];
    let slash = rest.find('/')?;
    let host = &rest[..slash];
    if !(host.is_empty() || host.eq_ignore_ascii_case("localhost")) {
        return None;
    }
    let path = &rest[slash..];
    Some(path.split(['?', '#']).next().unwrap_or(path))
}

/// Whether `path` has a `.` or `..` segment, written out or percent-encoded.
fn has_dot_segment(path: &str) -> bool {
    percent_decoded(path)
        .split(|&b| b == b'/')
        .any(|segment| segment == b"." || segment == b"..")
}

/// The folder path (`/a/b/`) a `file://` page may read.
fn file_read_scope(uri: &str) -> Option<&str> {
    let path = local_file_path(uri)?;
    if has_dot_segment(path) {
        return None;
    }
    let end = path.rfind('/')? + 1;
    (end > 1).then(|| &path[..end])
}

/// `s` with each `%XX` turned into its byte; a `%` not followed by two hex
/// digits stays as it is.
fn percent_decoded(s: &str) -> Vec<u8> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| (b as char).to_digit(16);
        if bytes[i] == b'%'
            && let (Some(h), Some(l)) = (
                bytes.get(i + 1).copied().and_then(hex),
                bytes.get(i + 2).copied().and_then(hex),
            )
        {
            out.push((h * 16 + l) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    out
}

/// A JS string literal for `s`.
fn js_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The component object nsh hosts for one `kumiko/webview` element.
pub struct KumikoWebView {
    container: Retained<NSView>,
    state: Rc<RefCell<WebState>>,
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
        let state = Rc::new(RefCell::new(WebState {
            container: container.clone(),
            cx,
            evaluations,
            handler,
            downloads,
            config: None,
            web: None,
            props: Props::default(),
            init_started: false,
            unavailable: false,
            pending_commands: Vec::new(),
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
        if let Ok(mut state) = state.try_borrow_mut() {
            state.initialize();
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
        if state.web.is_none() && !state.unavailable {
            state.pending_commands.push((name.to_owned(), args.clone()));
            return;
        }
        state.run_command(name, args);
    }
}
