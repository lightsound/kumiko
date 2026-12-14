//! The `kumiko/webview` native component: a WKWebView hosted as a registered
//! native component, with the parts of nsh's web view the browser shell uses.

use std::{
    cell::{Cell, RefCell},
    collections::{HashSet, VecDeque},
    ffi::{CStr, c_void},
    rc::Rc,
    sync::OnceLock,
    time::{Duration, Instant},
};

mod close_probe;
pub(crate) mod content_blocking;
mod dialogs;
mod downloads;
mod filter_convert;
mod geolocation;
mod input;
mod notification;
mod pdf;
mod permissions;
mod popup;
mod prewarm;
mod vault;

use downloads::Downloads;
use geolocation::Geolocation;
use notification::WebNotifications;
use permissions::{PermissionKind, SitePermissions};
pub(crate) use prewarm::prewarm_later;
use vault::Vault;

use crate::extensions;
use nsh_core::{EventPayload, JsonValue, PayloadValue, element::codes};
use nsh_platform_apple::web_evaluation::Evaluations;
use nsh_platform_macos::{ComponentContext, NativeComponent};
use objc2::{
    ClassType, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::{Allocated, Retained, Weak},
    runtime::{AnyClass, AnyObject, Bool, Sel},
    sel,
};
use objc2_app_kit::{NSAutoresizingMaskOptions, NSEventModifierFlags, NSView};
use objc2_foundation::{
    NSKeyValueObservingOptions, NSObject, NSObjectProtocol, NSRect, NSString, NSURL,
    NSURLErrorFailingURLErrorKey,
};
use serde_json::json;
use zeroize::Zeroizing;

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

pub(crate) fn webkit() -> bool {
    WEBKIT.get()
}

pub(crate) fn class(name: &CStr) -> Option<&'static AnyClass> {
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

/// Makes a WKWebView transparent through the long-standing private KVC key
/// `drawsBackground`.
///
/// This is a deliberate, documented exception to kumiko's documented-only
/// standard: it matches official NSH upstream behavior in
/// `nsh-platform-macos/src/native.rs` and has been stable since macOS 10.12.
/// KVC has no documented capability probe, and `respondsToSelector` is not
/// meaningful here because current WebKit exposes the implementation as the
/// underscored private property `_drawsBackground`, not as public selectors.
/// That property's presence is therefore used only as a forward-compatibility
/// guard: if WebKit removes the implementation, skip transparency instead of
/// raising NSUnknownKeyException. The residual risk that the property remains
/// but KVC lookup semantics change is accepted with the upstream exception.
pub(super) fn set_draws_background_transparent(web: &AnyObject) {
    let available = class(c"WKWebView").is_some_and(|cls| {
        // SAFETY: class_getProperty is documented Objective-C runtime API. It
        // is used only as a presence probe for the private implementation that
        // the deliberate KVC exception below depends on.
        unsafe { !objc2::ffi::class_getProperty(cls, c"_drawsBackground".as_ptr()).is_null() }
    });
    if !available {
        log::warn!(
            "kumiko/webview: WKWebView drawsBackground KVC key is unavailable; leaving the default opaque background"
        );
        return;
    }
    // SAFETY: NSObject's documented KVC entry point, used with the deliberate
    // private-key exception documented above. The value is an NSNumber bool.
    unsafe {
        let no: Retained<AnyObject> =
            msg_send![class(c"NSNumber").expect("Foundation"), numberWithBool: false];
        let _: () = msg_send![
            web,
            setValue: &*no,
            forKey: &*NSString::from_str("drawsBackground")
        ];
    }
}

/// Send a no-argument object-returning message without objc2's debug method
/// signature verification.
///
/// WebKit hands authentication challenges as a forwarding object whose class
/// does not directly implement the documented `NSURLAuthenticationChallenge`
/// methods, so verification reports a false "method not found" before the
/// runtime has a chance to forward the message.
///
/// # Safety
///
/// `selector` must name a no-argument selector that returns an object (or
/// nil) on `receiver`.
unsafe fn forwarded_object(receiver: &AnyObject, selector: Sel) -> *mut AnyObject {
    // SAFETY: the caller guarantees this exact message signature.
    let send: unsafe extern "C-unwind" fn(&AnyObject, Sel) -> *mut AnyObject =
        unsafe { std::mem::transmute(objc2::ffi::objc_msgSend as unsafe extern "C-unwind" fn()) };
    unsafe { send(receiver, selector) }
}

/// The integer-returning counterpart of [`forwarded_object`].
///
/// # Safety
///
/// `selector` must name a no-argument selector that returns an `NSInteger`.
unsafe fn forwarded_isize(receiver: &AnyObject, selector: Sel) -> isize {
    // SAFETY: the caller guarantees this exact message signature.
    let send: unsafe extern "C-unwind" fn(&AnyObject, Sel) -> isize =
        unsafe { std::mem::transmute(objc2::ffi::objc_msgSend as unsafe extern "C-unwind" fn()) };
    unsafe { send(receiver, selector) }
}

/// The one-argument class-message counterpart of [`forwarded_object`].
///
/// # Safety
///
/// `selector` must name a one-pointer-argument class selector that returns an
/// object (or nil).
unsafe fn forwarded_class_object(
    receiver: &AnyClass,
    selector: Sel,
    argument: *mut c_void,
) -> *mut AnyObject {
    // SAFETY: the caller guarantees this exact message signature.
    let send: unsafe extern "C-unwind" fn(&AnyClass, Sel, *mut c_void) -> *mut AnyObject =
        unsafe { std::mem::transmute(objc2::ffi::objc_msgSend as unsafe extern "C-unwind" fn()) };
    unsafe { send(receiver, selector, argument) }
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

/// Whether the webview's website data store writes data to disk. A missing
/// store is reported as persistent: diagnostics must fail closed, never give
/// a false incognito positive.
fn data_store_persistent(web: &AnyObject) -> bool {
    // SAFETY: WKWebView.configuration, WKWebViewConfiguration.websiteDataStore
    // and WKWebsiteDataStore.isPersistent are documented public API.
    unsafe {
        let config: Retained<AnyObject> = msg_send![web, configuration];
        let store: Option<Retained<AnyObject>> = msg_send![&config, websiteDataStore];
        let Some(store) = store else { return true };
        let persistent: Bool = msg_send![&store, isPersistent];
        persistent.as_bool()
    }
}

/// Navigation state of a WKWebView plus kumiko-only creation diagnostics.
fn navigation_state(web: &AnyObject, loading: bool, prewarm_adopted: bool) -> JsonValue {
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
        "dataStorePersistent": data_store_persistent(web),
        "prewarmAdopted": prewarm_adopted,
    })
}

/// Extension property bits for one deduplicated navigation-state transition.
/// `canGoBack`, persistence and prewarm diagnostics are webview-chrome state,
/// not extension tab properties, so they deliberately produce no bits.
fn extension_property_bits(previous: Option<&JsonValue>, current: &JsonValue) -> usize {
    let Some(previous) = previous else {
        return extensions::TAB_CHANGED_LOADING
            | extensions::TAB_CHANGED_TITLE
            | extensions::TAB_CHANGED_URL;
    };
    let mut bits = 0;
    if previous.get("loading") != current.get("loading") {
        bits |= extensions::TAB_CHANGED_LOADING;
    }
    if previous.get("title") != current.get("title") {
        bits |= extensions::TAB_CHANGED_TITLE;
    }
    if previous.get("url") != current.get("url") {
        bits |= extensions::TAB_CHANGED_URL;
    }
    bits
}

struct KumikoWebIvars {
    cx: ComponentContext,
    evaluations: Rc<Evaluations>,
    downloads: Rc<Downloads>,
    /// Trusted persistent permission props plus this component's session
    /// decisions. Incognito components consult only the session half.
    site_permissions: SitePermissions,
    navigation: Cell<Option<usize>>,
    /// Response policies that converted a navigation into a download.
    downloading: RefCell<HashSet<usize>>,
    /// The last navigation state this webview emitted; KVO reports every
    /// property transition, so identical payloads are noise rather than state.
    last_navigation_state: RefCell<Option<JsonValue>>,
    /// The last estimated-progress value this webview emitted.
    last_progress: Cell<Option<f64>>,
    /// Session-only TLS exceptions of this one component instance, keyed as
    /// `host` for the default HTTPS port and `host:port` otherwise.
    insecure_exceptions: RefCell<HashSet<String>>,
    /// CoreLocation backing of this one component instance's page shim.
    geolocation: Geolocation,
    /// Web Notification backing of this one component instance's page shim.
    notifications: WebNotifications,
    /// Password-vault capture/prompt state of this one component instance.
    vault: Vault,
    /// The webview whose page bridge this handler serves. Popup webviews use
    /// the exact configuration WebKit supplies, which can inherit this shared
    /// user-content controller; the weak owner lets the handler drop messages
    /// sent by those popups instead of attributing them to the tab.
    web: RefCell<Option<Weak<AnyObject>>>,
    /// One-shot credit for a file: load explicitly commanded by browser
    /// chrome. Page-initiated file: navigations never get this credit.
    shell_file_load: RefCell<Option<String>>,
    /// Canonical file: keys browser chrome has opened in this component. They
    /// are the only files a later Back/Forward or Reload navigation type may
    /// revisit; page links do not widen the set.
    opened_file_loads: RefCell<HashSet<String>>,
    /// Popup windows and openInNewTab emissions share one burst budget so a
    /// page cannot route around either shape of new-window creation.
    window_creations: Rc<RefCell<VecDeque<Instant>>>,
    /// Whether this component reused the prewarmed persistent-store webview.
    prewarm_adopted: Cell<bool>,
    /// The token of the close probe currently guarding this document, if any.
    /// While set, navigation policy cancels every navigation and new-window
    /// creation, JavaScript dialogs auto-complete, and downloads are refused:
    /// the closest documented approximation of WebKit's internal dismissal
    /// guards. It is cleared only by a matching endCloseProbe or by teardown.
    close_guard: Cell<Option<u64>>,
}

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
            // SAFETY: `webView` and `body` of a WKScriptMessage. The weak
            // owner comparison is object identity, not equality: a popup
            // inheriting this user-content controller through WebKit's exact
            // window.open configuration must not post into the tab's bridge.
            let sender: Option<Retained<AnyObject>> = unsafe { msg_send![message, webView] };
            let owner = self
                .ivars()
                .web
                .borrow()
                .as_ref()
                .and_then(Weak::load);
            let (Some(owner), Some(sender)) = (owner, sender) else {
                return;
            };
            if !std::ptr::eq(&*owner, &*sender) {
                log::warn!("kumiko/webview: ignored script message from an inherited popup bridge");
                return;
            }
            let body: Option<Retained<AnyObject>> = unsafe { msg_send![message, body] };
            // Vault posts carry a password across the page boundary. Every
            // bridge body is therefore zeroized on drop even though only the
            // consumed vault path ever contains secret material; WebKit's own
            // page-side copy is necessarily outside native control.
            let data = Zeroizing::new(body.map(|b| describe(&b)).unwrap_or_default());
            // Page bridge messages are forgeable, so a kumiko:open-tab post is
            // new-window creation just as much as window.open or target=_blank.
            // Count it in the same per-component budget before TypeScript can
            // turn it into browser UI. Explicit context-menu choices are chrome
            // gestures and do not arrive as this message type.
            if bridge_message_opens_tab(&data) && !admit_window_creation(&self.ivars().window_creations) {
                log::warn!("kumiko/webview: refused open-tab bridge burst");
                return;
            }
            if self
                .ivars()
                .vault
                .handle_script_message(&sender, message, data.as_str())
            {
                return;
            }
            if self
                .ivars()
                .geolocation
                .handle_script_message(&sender, message, data.as_str())
            {
                return;
            }
            if self.ivars().notifications.handle_script_message(
                &sender,
                message,
                &data,
                &self.ivars().cx,
            ) {
                return;
            }
            self.ivars().cx.emit("message", json!({ "data": data.as_str() }));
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
            // While a close probe owns this document, no navigation may leave
            // or reshape it: the guard is the documented-policy approximation
            // of WebKit's internal navigation-disabler during beforeunload.
            if self.ivars().close_guard.get().is_some() {
                // WKNavigationActionPolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            // SAFETY: WebKit's documented API (WKNavigationAction, WKFrameInfo,
            // WKSecurityOrigin and NSURLRequest).
            let (new_window, main_frame, url, scheme, navigation_type, modifiers, source_origin) = unsafe {
                let frame: Option<Retained<AnyObject>> = msg_send![action, targetFrame];
                let main_frame = frame.as_ref().is_some_and(|frame| {
                    let main: Bool = msg_send![frame, isMainFrame];
                    main.as_bool()
                });
                let request: Retained<AnyObject> = msg_send![action, request];
                let url: Option<Retained<NSURL>> = msg_send![&request, URL];
                let scheme = url
                    .as_ref()
                    .and_then(|u| u.scheme())
                    .map(|s| s.to_string().to_lowercase())
                    .unwrap_or_default();
                let source_frame: Option<Retained<AnyObject>> = msg_send![action, sourceFrame];
                let source_origin = source_frame
                    .and_then(|frame| {
                        let origin: Option<Retained<AnyObject>> = msg_send![&frame, securityOrigin];
                        origin.map(|origin| geolocation::security_origin_string(&origin))
                    })
                    .unwrap_or_default();
                let flags: NSEventModifierFlags = msg_send![action, modifierFlags];
                let navigation_type: isize = msg_send![action, navigationType];
                (
                    frame.is_none(),
                    main_frame,
                    url.and_then(|u| u.absoluteString())
                        .map(|s| s.to_string())
                        .unwrap_or_default(),
                    scheme,
                    navigation_type,
                    flags,
                    source_origin,
                )
            };
            let open_in_new_tab = |cx: &ComponentContext| {
                if !admit_window_creation(&self.ivars().window_creations) {
                    log::warn!("kumiko/webview: refused new-tab burst from web content");
                    return;
                }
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
            // A shell-initiated file load is a one-shot capability consumed by
            // the next matching main-frame action. Any other main-frame action
            // clears it so a cancelled or superseded browser load cannot be
            // replayed later by page content.
            let shell_file = main_frame && scheme == "file" && self.consume_shell_file_load(&url);
            // WKNavigationTypeBackForward = 2 and WKNavigationTypeReload = 3.
            // Those types are only noise signals because script history and
            // reload calls can produce them too; the opened-file set keeps the
            // concession narrow by applying only to files browser chrome has
            // already opened in this component. This is what preserves user
            // Back/Forward gestures and Reload for local files without opening
            // file: navigation to pages in general.
            let user_file_step = main_frame
                && scheme == "file"
                && matches!(navigation_type, 2 | 3)
                && self.opened_file_load(&url);
            if main_frame && !shell_file {
                self.clear_shell_file_load();
            }
            if main_frame && blocks_top_level_scheme(&scheme, &url) {
                log::warn!("kumiko/webview blocked top-level {scheme} navigation");
                decide.call((0isize,));
                return;
            }
            if !scheme.is_empty()
                && !matches!(scheme.as_str(), "http" | "https" | "about" | "data" | "blob" | "file")
            {
                // WKNavigationTypeLinkActivated = 0 is only a noise filter,
                // not a trust boundary: WebKit reports a script-synthesized
                // element.click() with the same type as a human link click.
                // The browser-chrome confirmation funnel in TypeScript is the
                // security boundary. Direct assignments such as location.href
                // are still filtered here; the macOS harness observes
                // navigationType -1 for them even though current SDK headers
                // name only WKNavigationTypeOther = 5.
                if navigation_type == 0 {
                    self.ivars().cx.emit(
                        "externalNavigation",
                        json!({ "url": url, "origin": source_origin }),
                    );
                } else {
                    log::warn!(
                        "kumiko/webview cancelled script-initiated external navigation (scheme {scheme}, navigationType {navigation_type})"
                    );
                }
                // WKNavigationActionPolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            if main_frame && scheme == "file" && !shell_file && !user_file_step {
                log::warn!("kumiko/webview blocked page-initiated file navigation");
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
            if main_frame {
                self.ivars().vault.note_navigation_target(&url);
            }
            // WKNavigationActionPolicyAllow = 1.
            decide.call((1isize,));
        }

        /// Server-trust challenges use only this component instance's
        /// session-memory exceptions. Every other authentication method keeps
        /// WebKit's default handling.
        #[unsafe(method(webView:didReceiveAuthenticationChallenge:completionHandler:))]
        fn authentication_challenge(
            &self,
            _web: &AnyObject,
            challenge: &AnyObject,
            complete: &block2::Block<dyn Fn(isize, *mut AnyObject)>,
        ) {
            // Foundation's documented enum values are UseCredential = 0 and
            // PerformDefaultHandling = 1.
            const USE_CREDENTIAL: isize = 0;
            const DEFAULT_HANDLING: isize = 1;
            let default = || {
                complete.call((DEFAULT_HANDLING, std::ptr::null_mut()));
            };
            // SAFETY: NSURLAuthenticationChallenge/NSURLProtectionSpace's
            // documented API, reached dynamically because WebKit's challenge
            // arrives as an object and Security types are not in objc2-foundation.
            unsafe {
                // WebKit's challenge object is a forwarding
                // `WKNSURLAuthenticationChallenge`: its documented methods
                // work, but its class does not implement them directly, which
                // makes objc2's debug verification panic before forwarding.
                // These sends therefore use the raw runtime entry point. The
                // selectors are Foundation's documented public API.
                let space = Retained::retain(forwarded_object(challenge, sel!(protectionSpace)));
                let Some(space) = space else {
                    default();
                    return;
                };
                let method: Option<Retained<NSString>> = Retained::retain(
                    forwarded_object(&space, sel!(authenticationMethod)) as *mut NSString,
                );
                if method.map(|m| m.to_string()).as_deref()
                    != Some("NSURLAuthenticationMethodServerTrust")
                {
                    default();
                    return;
                }
                let host: Option<Retained<NSString>> =
                    Retained::retain(forwarded_object(&space, sel!(host)) as *mut NSString);
                let port = forwarded_isize(&space, sel!(port));
                let key = host.and_then(|host| {
                    insecure_exception_key(&host.to_string(), u16::try_from(port).ok())
                });
                let Some(key) = key else {
                    default();
                    return;
                };
                if !self.ivars().insecure_exceptions.borrow().contains(&key) {
                    default();
                    return;
                }
                let trust = forwarded_object(&space, sel!(serverTrust)) as *mut c_void;
                if trust.is_null() {
                    default();
                    return;
                }
                let credential = class(c"NSURLCredential").and_then(|cls| {
                    Retained::retain(forwarded_class_object(
                        cls,
                        sel!(credentialForTrust:),
                        trust,
                    ))
                });
                let Some(credential) = credential else {
                    default();
                    return;
                };
                complete.call((
                    USE_CREDENTIAL,
                    &*credential as *const AnyObject as *mut AnyObject,
                ));
            }
        }

        /// The page's `getUserMedia` asks the user. Answers enter the same
        /// site-permission memory as the other consent prompts.
        #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
        fn media_capture(
            &self,
            web: &AnyObject,
            origin: &AnyObject,
            _frame: &AnyObject,
            kind: isize,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            // Full origins are the security boundary here: different schemes
            // or ports on one host must not inherit camera/microphone consent.
            let origin = geolocation::security_origin_string(origin);
            let permission_kind = PermissionKind::Media(kind);
            if let Some(granted) = self
                .ivars()
                .site_permissions
                .decision(&origin, permission_kind)
            {
                // WKPermissionDecisionGrant = 1, Deny = 2.
                decide.call((if granted { 1 } else { 2 },));
                return;
            }
            let permissions = self.ivars().site_permissions.clone();
            let cx = self.ivars().cx.clone();
            let decide = decide.copy();
            let prompt_origin = origin.clone();
            dialogs::media_permission(web, &origin, kind, move |granted| {
                permissions.remember_decision(&prompt_origin, permission_kind, granted);
                permissions.publish_decision(&cx, &prompt_origin, permission_kind, granted);
                // WKPermissionDecisionGrant = 1, Deny = 2.
                decide.call((if granted { 1 } else { 2 },));
            });
        }

        /// macOS 27 WebKit exposes a native geolocation provider and asks the
        /// embedding app for the origin decision. Use the same consent memory as
        /// the fallback shim; on older WebKit versions this
        /// selector simply never fires.
        #[unsafe(method(webView:requestGeolocationPermissionForOrigin:initiatedByFrame:decisionHandler:))]
        fn geolocation_permission(
            &self,
            web: &AnyObject,
            origin: &AnyObject,
            _frame: &AnyObject,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            let origin = geolocation::security_origin_string(origin);
            let decide = decide.copy();
            self.ivars().geolocation.request_webview_permission(
                web,
                origin,
                move |granted| {
                    // WKPermissionDecisionGrant = 1, Deny = 2.
                    decide.call((if granted { 1 } else { 2 },));
                },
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
            // A file picker is modal page UI too; it must not appear during a
            // close probe. Answer with no files, as a cancel would.
            if self.ivars().close_guard.get().is_some() {
                complete.call((std::ptr::null_mut(),));
                return;
            }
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
            // JavaScript dialogs must never appear while a close probe owns
            // the document: complete them invisibly, as WebKit's internal
            // dismissal guards do. alert has no answer, confirm is false,
            // prompt is nil.
            if self.ivars().close_guard.get().is_some() {
                complete.call(());
                return;
            }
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
            if self.ivars().close_guard.get().is_some() {
                complete.call((Bool::NO,));
                return;
            }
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
            if self.ivars().close_guard.get().is_some() {
                complete.call((std::ptr::null_mut(),));
                return;
            }
            dialogs::java_script_prompt(
                web,
                &prompt.to_string(),
                &default_text.map(|text| text.to_string()).unwrap_or_default(),
                complete,
            );
        }


        /// `window.open` receives a real native popup. The legacy `popup`
        /// event is now only a fallback for creation failure; emitting it for
        /// a successful popup would make the browser shell open a duplicate
        /// tab and break the opener relationship the native window provides.
        #[unsafe(method(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        fn create_web_view(
            &self,
            web: &AnyObject,
            config: &AnyObject,
            action: &AnyObject,
            features: &AnyObject,
        ) -> *mut AnyObject {
            if self.ivars().close_guard.get().is_some() {
                return std::ptr::null_mut();
            }
            if !admit_window_creation(&self.ivars().window_creations) {
                log::warn!("kumiko/webview: refused popup window creation burst");
                return std::ptr::null_mut();
            }
            if let Some(popup) = popup::create(
                config,
                action,
                features,
                self.ivars().cx.clone(),
                self.ivars().window_creations.clone(),
                unsafe { as_view(web).window() },
            ) {
                return Retained::autorelease_return(popup);
            }
            log::warn!("kumiko/webview: popup window creation failed");
            self.ivars()
                .cx
                .emit("popup", json!({ "url": popup::action_url(action) }));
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
            // A response arriving during a close probe belongs to a navigation
            // the guard is freezing; cancel rather than render or download it.
            if self.ivars().close_guard.get().is_some() {
                // WKNavigationResponsePolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            let response_target = main_frame_response_target(response);
            if let Some((scheme, url)) = response_target.as_ref()
                && blocks_top_level_scheme(scheme, url)
            {
                log::warn!("kumiko/webview blocked top-level {scheme} response");
                decide.call((0isize,));
                return;
            }
            let download = nsh_platform_apple::web_download::is_download(response);
            // Conservative blob policy: a tab's top-level blob URL may continue
            // only when WebKit is converting it to a download. Blob previews do
            // not render as top-level tab documents. Popup webviews have a
            // narrow exception because blob documents are how their window
            // content is represented. Same-document blob object use (images,
            // media, workers and downloads) is unaffected by these main-frame
            // navigation decisions.
            if response_target
                .as_ref()
                .is_some_and(|(scheme, _)| scheme == "blob")
                && !download
            {
                log::warn!("kumiko/webview blocked top-level blob response");
                decide.call((0isize,));
                return;
            }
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
            if self.ivars().close_guard.get().is_some() {
                close_probe::cancel_download_object(download);
                return;
            }
            self.ivars().downloads.adopt(download);
        }

        #[unsafe(method(webView:navigationResponse:didBecomeDownload:))]
        fn response_download(
            &self,
            _web: &AnyObject,
            _response: &AnyObject,
            download: &AnyObject,
        ) {
            if self.ivars().close_guard.get().is_some() {
                close_probe::cancel_download_object(download);
                return;
            }
            self.ivars().downloads.adopt(download);
        }

        #[unsafe(method(webView:didStartProvisionalNavigation:))]
        fn did_start(&self, web: &AnyObject, navigation: Option<&AnyObject>) {
            self.ivars().evaluations.navigated();
            self.ivars().geolocation.reset_for_navigation();
            self.ivars().notifications.reset_for_navigation(&self.ivars().cx);
            self.ivars().last_progress.set(None);
            self.ivars().navigation.set(navigation.map(download_key));
            self.ivars().cx.emit("loadStart", navigation_state(web, true, self.ivars().prewarm_adopted.get()));
            self.emit_navigation_state(web, true);
        }

        /// The only public committed-navigation boundary. `WKWebView.URL` may
        /// already contain a provisional target before this callback, so the
        /// vault samples it here and stores exact-origin identity itself.
        #[unsafe(method(webView:didCommitNavigation:))]
        fn did_commit(&self, web: &AnyObject, _navigation: Option<&AnyObject>) {
            self.ivars().vault.note_committed_url(&web_url(web));
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn process_terminated(&self, _web: &AnyObject) {
            self.ivars().evaluations.process_terminated();
            self.ivars().geolocation.reset_for_navigation();
            self.ivars().notifications.reset_for_navigation(&self.ivars().cx);
            self.ivars().vault.process_terminated();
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
            self.ivars().cx.emit("load", navigation_state(web, false, self.ivars().prewarm_adopted.get()));
            self.emit_navigation_state(web, false);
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
        let site_permissions = SitePermissions::new();
        let this = Self::alloc(mtm).set_ivars(KumikoWebIvars {
            cx: cx.clone(),
            evaluations,
            downloads,
            site_permissions: site_permissions.clone(),
            navigation: Cell::new(None),
            downloading: RefCell::new(HashSet::new()),
            last_navigation_state: RefCell::new(None),
            last_progress: Cell::new(None),
            insecure_exceptions: RefCell::new(HashSet::new()),
            geolocation: Geolocation::new(site_permissions.clone(), cx.clone()),
            notifications: WebNotifications::new(site_permissions.clone()),
            vault: Vault::new(cx.clone()),
            web: RefCell::new(None),
            shell_file_load: RefCell::new(None),
            opened_file_loads: RefCell::new(HashSet::new()),
            window_creations: Rc::new(RefCell::new(VecDeque::new())),
            prewarm_adopted: Cell::new(false),
            close_guard: Cell::new(None),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }

    /// Emits a navigation state only when its observable payload changed.
    /// KVO can fire for `URL` and `title` around the same logical navigation,
    /// while the delegate callbacks report the same transitions as well.
    fn emit_navigation_state(&self, web: &AnyObject, loading: bool) {
        let state = navigation_state(web, loading, self.ivars().prewarm_adopted.get());
        let mut last = self.ivars().last_navigation_state.borrow_mut();
        if last.as_ref() == Some(&state) {
            return;
        }
        let property_bits = extension_property_bits(last.as_ref(), &state);
        *last = Some(state.clone());
        drop(last);
        extensions::note_navigation_state(web, property_bits);
        self.ivars().cx.emit("navigationStateChange", state);
    }

    /// Emits WebKit's documented estimated-progress KVO value as a lightweight
    /// event, clamped to its documented 0...1 range and de-duplicated because
    /// unrelated navigation callbacks can make KVO report the same value again.
    fn emit_progress(&self, web: &AnyObject) {
        // SAFETY: WKWebView's documented estimatedProgress getter.
        let progress: f64 = unsafe { msg_send![web, estimatedProgress] };
        if !progress.is_finite() {
            return;
        }
        let progress = progress.clamp(0.0, 1.0);
        if self.ivars().last_progress.get() == Some(progress) {
            return;
        }
        self.ivars().last_progress.set(Some(progress));
        self.ivars()
            .cx
            .emit("progress", json!({ "progress": progress }));
    }

    /// Arms the tokened close guard. A newer token supersedes an older one;
    /// the guard is never visible to page JavaScript.
    fn begin_close_guard(&self, token: u64) {
        self.ivars().close_guard.set(Some(token));
    }

    /// Clears the close guard exactly once per token. A mismatched or stale
    /// token must never clear another probe's guard.
    fn end_close_guard(&self, token: u64) {
        if self.ivars().close_guard.get() == Some(token) {
            self.ivars().close_guard.set(None);
        }
    }

    /// Stops this component's CoreLocation service before the web object graph
    /// is torn down.
    fn geolocation_shutdown(&self) {
        self.ivars().geolocation.shutdown();
    }

    /// Closes this component's live host notifications before teardown.
    fn notifications_shutdown(&self) {
        self.ivars().notifications.shutdown(&self.ivars().cx);
    }

    /// Destroys this component's pending captured credential before teardown.
    fn vault_shutdown(&self) {
        self.ivars().vault.shutdown();
    }

    /// Adds a session-only server-trust exception. It belongs to this handler,
    /// hence to exactly one component instance; it is never persisted or shared
    /// across tabs.
    fn allow_insecure(&self, host: &str, port: Option<u16>) {
        let Some(key) = insecure_exception_key(host, port) else {
            return;
        };
        if self
            .ivars()
            .insecure_exceptions
            .borrow_mut()
            .insert(key.clone())
        {
            log::warn!("kumiko/webview: session-only insecure TLS exception added for {key}");
        }
    }

    /// Marks the next matching file: main-frame navigation as browser-chrome
    /// initiated. The pending credit is deliberately one-shot; only its
    /// consumption records an opened file for later Back/Forward or Reload.
    fn mark_shell_file_load(&self, url: &str) {
        if let Some(key) = file_credit_key(url) {
            *self.ivars().shell_file_load.borrow_mut() = Some(key);
        }
    }

    fn consume_shell_file_load(&self, url: &str) -> bool {
        let expected = self.ivars().shell_file_load.borrow_mut().take();
        let key = file_credit_key(url);
        let opened = expected.is_some() && expected == key;
        if opened && let Some(key) = key {
            self.ivars().opened_file_loads.borrow_mut().insert(key);
        }
        opened
    }

    fn opened_file_load(&self, url: &str) -> bool {
        file_credit_key(url)
            .is_some_and(|key| self.ivars().opened_file_loads.borrow().contains(&key))
    }

    fn clear_shell_file_load(&self) {
        *self.ivars().shell_file_load.borrow_mut() = None;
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

/// Normalizes and keys one insecure TLS exception. HTTPS's default port is
/// implicit in the key; non-default ports are included. IPv6 brackets written
/// by URL APIs are removed because protection-space hosts are unbracketed.
fn insecure_exception_key(host: &str, port: Option<u16>) -> Option<String> {
    let host = host.trim();
    let host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host)
        .to_lowercase();
    if host.is_empty()
        || host
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '?' | '#' | '@'))
    {
        return None;
    }
    Some(match port {
        None | Some(443) => host,
        Some(port) => format!("{host}:{port}"),
    })
}

/// The identity of a native object (a navigation) in a map.
fn download_key(object: &AnyObject) -> usize {
    object as *const AnyObject as usize
}

const WINDOW_CREATION_BURST_LIMIT: usize = 3;
const WINDOW_CREATION_BURST_WINDOW: Duration = Duration::from_secs(10);

fn admit_window_creation_at(recent: &mut VecDeque<Instant>, now: Instant) -> bool {
    while recent
        .front()
        .is_some_and(|at| now.duration_since(*at) >= WINDOW_CREATION_BURST_WINDOW)
    {
        recent.pop_front();
    }
    if recent.len() >= WINDOW_CREATION_BURST_LIMIT {
        return false;
    }
    recent.push_back(now);
    true
}

/// Admits one popup/openInNewTab attempt into the shared per-component burst
/// budget. Attempts, not only successful windows, count: otherwise failure
/// fallback churn would keep the door open indefinitely.
pub(super) fn admit_window_creation(recent: &Rc<RefCell<VecDeque<Instant>>>) -> bool {
    admit_window_creation_at(&mut recent.borrow_mut(), Instant::now())
}

/// Whether a page-bridge message asks TypeScript to create a tab. Only the
/// exact navigation message is counted; context-menu reports are not window
/// creation until the user chooses an action in browser chrome.
fn bridge_message_opens_tab(data: &str) -> bool {
    serde_json::from_str::<JsonValue>(data)
        .ok()
        .and_then(|value| value.get("type")?.as_str().map(str::to_owned))
        .as_deref()
        == Some("kumiko:open-tab")
}

/// Schemes that must never render as a top-level document. `about:blank`
/// remains allowed because harnesses and WebKit use it as the empty document.
pub(super) fn blocks_top_level_scheme(scheme: &str, url: &str) -> bool {
    matches!(scheme, "data" | "javascript" | "vbscript")
        || (scheme == "about"
            && !url
                .split(['?', '#'])
                .next()
                .unwrap_or(url)
                .eq_ignore_ascii_case("about:blank"))
}

/// The canonical comparison key of a local file URL. Query and fragment
/// differences do not change which file a browser-chrome load credited.
fn file_credit_key(url: &str) -> Option<String> {
    let nsurl = NSURL::URLWithString(&NSString::from_str(url))?;
    let absolute = nsurl.absoluteString()?.to_string();
    if !absolute
        .get(..5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:"))
    {
        return None;
    }
    Some(
        absolute
            .split(['?', '#'])
            .next()
            .unwrap_or(absolute.as_str())
            .to_owned(),
    )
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
    (float.fract() == 0.0 && float >= 1.0 && float < 9.0e15).then_some(float as u64)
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

impl Drop for KumikoWebView {
    fn drop(&mut self) {
        // `WebState` is shared through `Rc` with asynchronous initialization
        // and WebKit-owned helper objects, so neither this component drop nor
        // `WebState::drop` is a reliable browser-close boundary; the browserClose
        // command is authoritative. This is only a backstop against leaking a registration
        // if native ownership eventually does destroy the component first.
        if let Ok(mut state) = self.state.try_borrow_mut() {
            if let Some(tab) = state.extension_tab.take() {
                extensions::unregister_tab(&tab);
            }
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

#[cfg(test)]
mod tests {
    use super::{
        WINDOW_CREATION_BURST_WINDOW, admit_window_creation_at, blocks_top_level_scheme,
        bridge_message_opens_tab, file_credit_key, insecure_exception_key,
    };
    use std::{collections::VecDeque, time::Duration, time::Instant};

    #[test]
    fn window_creation_burst_admits_three_then_refuses_until_the_window_ages() {
        let start = Instant::now();
        let mut recent = VecDeque::new();
        for index in 0..3 {
            assert!(admit_window_creation_at(
                &mut recent,
                start + Duration::from_millis(index)
            ));
        }
        assert!(!admit_window_creation_at(
            &mut recent,
            start + Duration::from_secs(1)
        ));
        assert_eq!(recent.len(), 3);
        assert!(!admit_window_creation_at(
            &mut recent,
            start + WINDOW_CREATION_BURST_WINDOW - Duration::from_millis(1)
        ));
        assert!(admit_window_creation_at(
            &mut recent,
            start + WINDOW_CREATION_BURST_WINDOW
        ));
        assert_eq!(recent.len(), 3);
    }

    #[test]
    fn dangerous_top_level_schemes_are_blocked_except_about_blank() {
        for (scheme, url) in [
            ("data", "data:text/html,<h1>x</h1>"),
            ("javascript", "javascript:alert(1)"),
            ("vbscript", "vbscript:msgbox(1)"),
            ("about", "about:srcdoc"),
        ] {
            assert!(blocks_top_level_scheme(scheme, url), "{scheme} {url}");
        }
        for (scheme, url) in [
            ("about", "about:blank"),
            ("about", "about:blank#fragment"),
            ("about", "about:blank?query"),
            ("http", "http://example.com/"),
            ("https", "https://example.com/"),
            ("file", "file:///tmp/index.html"),
            ("blob", "blob:https://example.com/id"),
        ] {
            assert!(!blocks_top_level_scheme(scheme, url), "{scheme} {url}");
        }
    }

    #[test]
    fn file_load_credit_keys_ignore_fragments_and_reject_non_file_urls() {
        assert_eq!(
            file_credit_key("file:///tmp/kumiko-file.html#one"),
            file_credit_key("file:///tmp/kumiko-file.html?x=1#two")
        );
        assert_eq!(file_credit_key("https://example.com/"), None);
        assert_eq!(file_credit_key("not a url"), None);
    }

    #[test]
    fn only_open_tab_bridge_messages_count_as_window_creation() {
        assert!(bridge_message_opens_tab(
            r#"{"type":"kumiko:open-tab","url":"https://example.com/"}"#
        ));
        assert!(!bridge_message_opens_tab(
            r#"{"type":"kumiko:context-menu","link":{"url":"https://example.com/"}}"#
        ));
        assert!(!bridge_message_opens_tab(
            r#"{"type":"kumiko:open-external","url":"mailto:a@b.c"}"#
        ));
        assert!(!bridge_message_opens_tab("not json"));
    }

    #[test]
    fn insecure_exception_keys_match_host_and_non_default_port() {
        assert_eq!(
            insecure_exception_key("EXAMPLE.com", None),
            Some("example.com".to_owned())
        );
        assert_eq!(
            insecure_exception_key("EXAMPLE.com", Some(443)),
            Some("example.com".to_owned())
        );
        assert_eq!(
            insecure_exception_key("EXAMPLE.com", Some(8443)),
            Some("example.com:8443".to_owned())
        );
        assert_eq!(
            insecure_exception_key("[::1]", Some(8443)),
            Some("::1:8443".to_owned())
        );
    }

    #[test]
    fn insecure_exception_keys_reject_empty_and_url_delimiters() {
        for host in [
            "",
            " ",
            "ex ample.com",
            "example.com/path",
            "example.com?",
            "example.com#",
            "user@example.com",
        ] {
            assert_eq!(insecure_exception_key(host, None), None, "{host:?}");
        }
    }
}
