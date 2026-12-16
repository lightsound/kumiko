//! Real popup windows for `window.open`.
//!
//! A popup is deliberately independent of kumiko's tab strip in v1: the tab
//! strip is TypeScript application state, while OAuth-style popups are
//! transient native windows owned by WebKit's window-open flow. The native
//! registry below owns each window/webview/delegate graph until either the
//! page calls `window.close()` or AppKit reports the window closing.

use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, VecDeque},
    ffi::c_void,
    rc::Rc,
    time::Instant,
};

use nsh_platform_macos::ComponentContext;
use objc2::{
    ClassType, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::{Allocated, Retained, Weak},
    runtime::{AnyClass, AnyObject, Bool, Sel},
    sel,
};
use objc2_app_kit::{
    NSAlert, NSAlertSecondButtonReturn, NSApplication, NSAutoresizingMaskOptions,
    NSBackingStoreType, NSView, NSWindow, NSWindowStyleMask,
};
use objc2_foundation::{
    NSKeyValueObservingOptions, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
    NSURL,
};
use serde_json::json;

use super::navigation_policy::{admit_window_creation, blocks_top_level_scheme};
use super::{as_view, class, close_probe, forwarded_object, web_url, webkit};

thread_local! {
    /// Live popups, keyed by the diagnostic id emitted in `popupWindow`.
    /// Everything in this module is created and called on the main thread;
    /// the thread-local is therefore a lifetime registry, not shared state.
    static POPUPS: RefCell<HashMap<usize, PopupState>> = RefCell::new(HashMap::new());
    static NEXT_POPUP_ID: Cell<usize> = const { Cell::new(1) };
    /// Close-probe tokens of popups. They are correlation ids inside native
    /// memory only — never exposed to page JavaScript.
    static NEXT_CLOSE_TOKEN: Cell<u64> = const { Cell::new(1) };
}

fn next_close_token() -> u64 {
    NEXT_CLOSE_TOKEN.with(|next| {
        let token = next.get();
        next.set(token.saturating_add(1).max(1));
        token
    })
}

struct PopupState {
    url: String,
    window: Retained<NSWindow>,
    /// The window hosting the opener webview. Popups remain independent
    /// native windows; this weak edge exists only to return keyboard focus
    /// when the key popup is closed.
    opener_window: Option<Weak<NSWindow>>,
    web: Retained<AnyObject>,
    handler: Retained<KumikoPopupHandler>,
    observer: Retained<KumikoPopupObserver>,
}

/// The context of the popup title KVO registrations. Using this observer
/// class's address keeps it distinct from observations WebKit or a superclass
/// makes, and from the tab webview observer's context.
fn popup_kvo_context() -> *mut c_void {
    KumikoPopupObserver::class() as *const AnyClass as *mut c_void
}

struct KumikoPopupObserverIvars {
    /// The registry owns both objects. Keeping this weak makes KVO inert if
    /// the delegate is released first and avoids every possible strong cycle.
    handler: Weak<KumikoPopupHandler>,
}

define_class!(
    /// Old-style KVO observer for the documented `title` property of a popup
    /// WKWebView. The popup window title is the only chrome state v1 tracks.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = KumikoPopupObserverIvars]
    #[name = "KumikoPopupObserver"]
    struct KumikoPopupObserver;

    unsafe impl NSObjectProtocol for KumikoPopupObserver {}

    impl KumikoPopupObserver {
        #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
        fn observe_value(
            &self,
            key_path: Option<&NSString>,
            object: Option<&AnyObject>,
            change: Option<&AnyObject>,
            context: *mut c_void,
        ) {
            if context != popup_kvo_context() {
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
            handler.title_changed(web);
        }
    }
);

impl KumikoPopupObserver {
    fn new(mtm: MainThreadMarker, handler: &Retained<KumikoPopupHandler>) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(KumikoPopupObserverIvars {
            handler: Weak::from(handler),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

struct KumikoPopupIvars {
    id: usize,
    /// Diagnostic/lifecycle events go to the originating tab component. This
    /// is deliberately not a browsing-data bridge into TypeScript.
    events: ComponentContext,
    last_title: RefCell<Option<String>>,
    /// The initial blob document URL WebKit requested when this popup was
    /// created. It may be consumed once by the first main-frame navigation;
    /// it is not a standing permission for later blob navigations.
    initial_blob: RefCell<Option<String>>,
    /// Nested popups share the originating component's window-creation burst
    /// budget instead of receiving a fresh allowance per popup.
    window_creations: Rc<RefCell<VecDeque<Instant>>>,
    /// The token of the close probe currently guarding this popup, if any.
    /// Popups have no browser-shell owner, so the whole close probe/timeout/
    /// confirmation flow is native and self-contained; the token correlates
    /// late probe answers and the timeout with the request they belong to.
    close_token: Cell<Option<u64>>,
    /// A native close confirmation alert is currently presented.
    close_confirming: Cell<bool>,
    /// The presented close confirmation, kept so browser chrome can answer it
    /// through its real buttons in harness runs.
    close_alert: RefCell<Option<Retained<NSAlert>>>,
    /// The user began closing while this popup was key. This survives the
    /// close-confirmation alert (which can itself take key focus), but is
    /// cleared if an unconfirmed close loses key focus before approval.
    restore_opener_on_close: Cell<bool>,
}

define_class!(
    /// Navigation, UI and window delegate of one popup. The three delegate
    /// roles live on one object, as they do for the tab webview handler.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = KumikoPopupIvars]
    #[name = "KumikoPopupHandler"]
    struct KumikoPopupHandler;

    unsafe impl NSObjectProtocol for KumikoPopupHandler {}

    impl KumikoPopupHandler {
        /// Popup navigations are intentionally narrower than tab navigations:
        /// ordinary web schemes stay in the popup; external schemes are
        /// cancelled and logged rather than routed through browser-shell TS.
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        fn decide_policy(
            &self,
            web: &AnyObject,
            action: &AnyObject,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            // The close guard freezes the document exactly as it does in the
            // tab webview: no navigation may proceed while a close decision
            // is pending.
            if self.ivars().close_token.get().is_some() {
                // WKNavigationActionPolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            // SAFETY: WebKit's documented WKNavigationAction, WKFrameInfo and
            // NSURLRequest API.
            let (new_window, main_frame, url, scheme, navigation_type, request) = unsafe {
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
                let navigation_type: isize = msg_send![action, navigationType];
                (
                    frame.is_none(),
                    main_frame,
                    url.and_then(|u| u.absoluteString())
                        .map(|s| s.to_string())
                        .unwrap_or_default(),
                    scheme,
                    navigation_type,
                    request,
                )
            };
            if !matches!(scheme.as_str(), "http" | "https" | "about" | "data" | "blob" | "file")
                && !scheme.is_empty()
            {
                log::warn!(
                    "kumiko/webview popup: cancelled external navigation scheme for {url}"
                );
                // WKNavigationActionPolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            // targetFrame is nil for the target=_blank case that this popup
            // deliberately rewrites into itself, so dangerous schemes must be
            // stopped for that shape as well as for ordinary main frames.
            if (main_frame || new_window) && blocks_top_level_scheme(&scheme, &url) {
                log::warn!("kumiko/webview popup blocked top-level {scheme} navigation");
                decide.call((0isize,));
                return;
            }
            if (main_frame || new_window) && scheme == "file" {
                log::warn!("kumiko/webview popup blocked page-initiated file navigation");
                decide.call((0isize,));
                return;
            }
            if main_frame && scheme == "blob" {
                let initial = self.ivars().initial_blob.borrow_mut().take();
                // Blob is the popup mechanism itself in kumiko's window.open
                // flow. Once the popup is already a blob document, another
                // blob navigation stays within the same same-origin object
                // capability the page already had; block only a script
                // navigation that reaches blob from a non-blob popup document.
                // Link activations also remain allowed here because the
                // same-popup target=_blank compatibility path depends on them.
                let current_is_blob = web_url(web)
                    .get(..5)
                    .is_some_and(|scheme| scheme.eq_ignore_ascii_case("blob:"));
                if initial.as_deref() != Some(url.as_str()) && !current_is_blob && navigation_type != 0 {
                    log::warn!("kumiko/webview popup blocked script-initiated top-level blob navigation");
                    decide.call((0isize,));
                    return;
                }
            }
            // v1 choice: a link with target=_blank inside a popup is loaded in
            // that same popup. Loading it explicitly is needed because its
            // target frame is nil; merely allowing the action would ask
            // WebKit for another new window. Only link activations are
            // rewritten this way so the initial window.open request cannot be
            // reloaded underneath script that is writing into about:blank.
            if new_window && navigation_type == 0 {
                // SAFETY: WebKit's documented loadRequest: API.
                unsafe {
                    let _: Option<Retained<AnyObject>> = msg_send![web, loadRequest: &*request];
                }
                decide.call((0isize,));
                return;
            }
            // WKNavigationActionPolicyAllow = 1.
            decide.call((1isize,));
        }

        /// Nested `window.open` receives the same real-popup treatment.
        #[unsafe(method(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        fn create_web_view(
            &self,
            web: &AnyObject,
            config: &AnyObject,
            action: &AnyObject,
            features: &AnyObject,
        ) -> *mut AnyObject {
            if self.ivars().close_token.get().is_some() {
                return std::ptr::null_mut();
            }
            if !admit_window_creation(&self.ivars().window_creations) {
                log::warn!("kumiko/webview popup: refused nested popup burst");
                return std::ptr::null_mut();
            }
            if let Some(popup) = create(
                config,
                action,
                features,
                self.ivars().events.clone(),
                self.ivars().window_creations.clone(),
                unsafe { as_view(web).window() },
            ) {
                return Retained::autorelease_return(popup);
            }
            self.ivars()
                .events
                .emit("popup", json!({ "url": action_url(action) }));
            std::ptr::null_mut()
        }

        /// OAuth completion pages commonly end with `window.close()`. WebKit
        /// reports that here; close the AppKit window and tear down the graph.
        #[unsafe(method(webViewDidClose:))]
        fn web_view_did_close(&self, _web: &AnyObject) {
            let restore = opener_restore_parts(self.ivars().id);
            restore_opener_before_close(&self.ivars().events, self.ivars().id, restore);
            teardown(self.ivars().id, true);
        }

        /// `alert()`: a sheet on the popup window when there is one.
        #[unsafe(method(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn java_script_alert(
            &self,
            web: &AnyObject,
            message: &NSString,
            _frame: &AnyObject,
            complete: &block2::Block<dyn Fn()>,
        ) {
            if self.ivars().close_token.get().is_some() {
                complete.call(());
                return;
            }
            super::dialogs::java_script_alert(web, &message.to_string(), complete);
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
            if self.ivars().close_token.get().is_some() {
                complete.call((Bool::NO,));
                return;
            }
            super::dialogs::java_script_confirm(web, &message.to_string(), complete);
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
            if self.ivars().close_token.get().is_some() {
                complete.call((std::ptr::null_mut(),));
                return;
            }
            super::dialogs::java_script_prompt(
                web,
                &prompt.to_string(),
                &default_text.map(|text| text.to_string()).unwrap_or_default(),
                complete,
            );
        }


        /// The red close button (and `performClose:`, its automatable proxy)
        /// consults the delegate before closing. The close is always vetoed
        /// here: the best-effort probe decides asynchronously, and approval
        /// closes through plain `close()`, which documentedly does not consult
        /// this method — so no reentrancy flag is needed. Repeated presses
        /// coalesce into the pending decision.
        #[unsafe(method(windowShouldClose:))]
        fn window_should_close(&self, window: &NSWindow) -> Bool {
            if self.ivars().close_token.get().is_some() || self.ivars().close_confirming.get() {
                return Bool::NO;
            }
            self.ivars().restore_opener_on_close.set(window.isKeyWindow());
            request_close(self.ivars().id);
            Bool::NO
        }

        /// Losing key focus before an unconfirmed probe resolves means the
        /// user or the window server has moved focus elsewhere. The pending
        /// close must not later steal it back. Confirmation sheets are the
        /// exception: they can take key focus themselves while still being
        /// part of the popup's close interaction.
        #[unsafe(method(windowDidResignKey:))]
        fn window_did_resign_key(&self, _notification: &AnyObject) {
            if self.ivars().close_token.get().is_some() && !self.ivars().close_confirming.get() {
                self.ivars().restore_opener_on_close.set(false);
            }
        }

        /// The red close button arrives here through NSWindow's delegate.
        #[unsafe(method(windowWillClose:))]
        fn window_will_close(&self, _notification: &AnyObject) {
            teardown(self.ivars().id, false);
        }
    }
);

impl KumikoPopupHandler {
    fn new(
        mtm: MainThreadMarker,
        id: usize,
        events: ComponentContext,
        initial_url: &str,
        window_creations: Rc<RefCell<VecDeque<Instant>>>,
    ) -> Retained<Self> {
        let initial_blob = initial_url
            .get(..5)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("blob:"))
            .then(|| initial_url.to_owned());
        let this = Self::alloc(mtm).set_ivars(KumikoPopupIvars {
            id,
            events,
            last_title: RefCell::new(None),
            initial_blob: RefCell::new(initial_blob),
            window_creations,
            close_token: Cell::new(None),
            close_confirming: Cell::new(false),
            close_alert: RefCell::new(None),
            restore_opener_on_close: Cell::new(false),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }

    /// Copies the webview's KVO-observed title into its window title and
    /// emits the harness-visible diagnostic transition.
    fn title_changed(&self, web: &AnyObject) {
        // SAFETY: WKWebView's documented title getter.
        let title: Option<Retained<NSString>> = unsafe { msg_send![web, title] };
        let title = title.map(|title| title.to_string()).unwrap_or_default();
        {
            let mut last = self.ivars().last_title.borrow_mut();
            if last.as_deref() == Some(title.as_str()) {
                return;
            }
            *last = Some(title.clone());
        }
        set_window_title(self.ivars().id, &title);
        emit_popup_event(
            &self.ivars().events,
            self.ivars().id,
            "title",
            web_url(web),
            Some(&title),
            None,
        );
    }
}

/// Extracts the request URL WebKit intended for the popup.
pub(super) fn action_url(action: &AnyObject) -> String {
    // SAFETY: WKNavigationAction's and NSURLRequest's documented API.
    unsafe {
        let request: Retained<AnyObject> = msg_send![action, request];
        let url: Option<Retained<NSURL>> = msg_send![&request, URL];
        url.and_then(|u| u.absoluteString())
            .map(|s| s.to_string())
            .unwrap_or_default()
    }
}

fn popup_count() -> usize {
    POPUPS.with(|popups| popups.borrow().len())
}

fn emit_popup_event(
    events: &ComponentContext,
    id: usize,
    phase: &str,
    url: String,
    title: Option<&str>,
    size: Option<(f64, f64)>,
) {
    let mut payload = json!({
        "id": id,
        "phase": phase,
        "url": url,
        "count": popup_count(),
    });
    if let Some(title) = title {
        payload["title"] = json!(title);
    }
    if let Some((width, height)) = size {
        payload["width"] = json!(width);
        payload["height"] = json!(height);
    }
    let key = POPUPS.with(|popups| {
        popups
            .borrow()
            .get(&id)
            .map(|state| state.window.isKeyWindow())
    });
    if let Some(key) = key {
        payload["key"] = json!(key);
    }
    if let Some(mtm) = MainThreadMarker::new() {
        payload["appActive"] = json!(NSApplication::sharedApplication(mtm).isActive());
    }
    events.emit("popupWindow", payload);
}

fn set_window_title(id: usize, title: &str) {
    POPUPS.with(|popups| {
        if let Some(state) = popups.borrow().get(&id) {
            state.window.setTitle(&NSString::from_str(title));
        }
    });
}

/// Reads a nullable NSNumber property of WKWindowFeatures.
///
/// # Safety
///
/// `selector` must be one of WKWindowFeatures' nullable NSNumber getters.
unsafe fn feature_number(features: &AnyObject, selector: Sel) -> Option<f64> {
    // SAFETY: the getter is a documented no-argument object-returning
    // property. Raw sending is used here because the selector is dynamic.
    let object = unsafe { Retained::retain(forwarded_object(features, selector)) }?;
    let is_number = class(c"NSNumber").is_some_and(|number_class| {
        // SAFETY: NSObject's documented class introspection.
        let is_number: Bool = unsafe { msg_send![&*object, isKindOfClass: number_class] };
        is_number.as_bool()
    });
    if !is_number {
        return None;
    }
    // SAFETY: NSNumber's documented doubleValue getter.
    let value: f64 = unsafe { msg_send![&*object, doubleValue] };
    value.is_finite().then_some(value)
}

fn primary_screen_height() -> Option<f64> {
    // SAFETY: NSScreen's documented screens array, firstObject and frame
    // properties. The first screen is the primary display whose top-left web
    // coordinates window.open uses; mainScreen would follow the key window
    // instead and would convert positions wrongly on a secondary display.
    unsafe {
        let screens: Option<Retained<AnyObject>> = msg_send![class(c"NSScreen")?, screens];
        let screen: Option<Retained<AnyObject>> = msg_send![&*screens?, firstObject];
        let frame: NSRect = msg_send![&*screen?, frame];
        Some(frame.origin.y + frame.size.height)
    }
}

/// The popup content rectangle and whether windowFeatures supplied a screen
/// position. Width and height default to a conventional OAuth popup size.
fn popup_frame(features: &AnyObject) -> (NSRect, NSSize, bool) {
    // SAFETY: these are the documented nullable WKWindowFeatures getters.
    let (feature_width, feature_height, feature_x, feature_y) = unsafe {
        (
            feature_number(features, sel!(width)),
            feature_number(features, sel!(height)),
            feature_number(features, sel!(x)),
            feature_number(features, sel!(y)),
        )
    };
    let width = feature_width.unwrap_or(600.0).clamp(1.0, 10_000.0);
    let height = feature_height.unwrap_or(700.0).clamp(1.0, 10_000.0);
    let positioned = feature_x.is_some() || feature_y.is_some();
    let screen_height = primary_screen_height().unwrap_or(1_000.0);
    // Web window coordinates are top-left based, while an NSRect origin is
    // bottom-left based. Missing coordinates use a stable nominal position;
    // fully unspecified windows are cascaded after creation instead.
    let x = feature_x.unwrap_or(100.0);
    let top = feature_y.unwrap_or(100.0);
    let y = screen_height - top - height;
    let size = NSSize::new(width, height);
    (NSRect::new(NSPoint::new(x, y), size), size, positioned)
}

/// Creates, displays and registers one real popup. The configuration object
/// is the exact object WebKit passed to the delegate method; copying it would
/// lose WebKit's opener/process-pool relationship.
pub(super) fn create(
    config: &AnyObject,
    action: &AnyObject,
    features: &AnyObject,
    events: ComponentContext,
    window_creations: Rc<RefCell<VecDeque<Instant>>>,
    opener_window: Option<Retained<NSWindow>>,
) -> Option<Retained<AnyObject>> {
    if !webkit() {
        return None;
    }
    let mtm = MainThreadMarker::new()?;
    let url = action_url(action);
    let id = NEXT_POPUP_ID.with(|next| {
        let id = next.get();
        next.set(id.saturating_add(1));
        id
    });
    let (content_rect, content_size, positioned) = popup_frame(features);
    let web_frame = NSRect::new(NSPoint::new(0.0, 0.0), content_size);
    let handler = KumikoPopupHandler::new(mtm, id, events.clone(), &url, window_creations);
    let observer = KumikoPopupObserver::new(mtm, &handler);

    // SAFETY: WebKit's documented WKWebView initializer. The exact borrowed
    // configuration object is passed through, as required by createWebView.
    let web: Retained<AnyObject> = unsafe {
        let alloc: Allocated<AnyObject> = msg_send![class(c"WKWebView")?, alloc];
        msg_send![alloc, initWithFrame: web_frame, configuration: config]
    };

    // SAFETY: delegates are main-thread objects; observation is removed in
    // teardown before either object is released.
    unsafe {
        let _: () = msg_send![&web, setNavigationDelegate: &**handler];
        let _: () = msg_send![&web, setUIDelegate: &**handler];
        set_popup_observation(&web, &observer, true);
    }

    let container = NSView::new(mtm);
    container.setFrame(web_frame);
    // SAFETY: a WKWebView is an NSView.
    unsafe {
        let view = as_view(&web);
        view.setFrame(web_frame);
        view.setAutoresizingMask(
            NSAutoresizingMaskOptions::ViewWidthSizable
                | NSAutoresizingMaskOptions::ViewHeightSizable,
        );
        container.addSubview(view);
    }

    let style = NSWindowStyleMask::Titled
        | NSWindowStyleMask::Closable
        | NSWindowStyleMask::Miniaturizable
        | NSWindowStyleMask::Resizable;
    // SAFETY: AppKit's documented NSWindow initializer on the main thread.
    let window = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(mtm),
            content_rect,
            style,
            NSBackingStoreType::Buffered,
            false,
        )
    };
    // The registry controls the lifetime. AppKit's releasedWhenClose behavior
    // must not race Rust's ownership.
    unsafe { window.setReleasedWhenClosed(false) };
    window.setContentView(Some(&container));
    window.setTitle(&NSString::from_str("Popup"));
    // SAFETY: NSWindow's delegate is an object property. The generated typed
    // setter is protocol-constrained, while this handler implements the
    // informal delegate methods dynamically.
    unsafe {
        let _: () = msg_send![&*window, setDelegate: &**handler];
    }
    if !positioned {
        window.cascadeTopLeftFromPoint(NSPoint::new(0.0, 0.0));
    }
    // WebKit requires the returned webview to be visible for window.open to
    // succeed. Making it key is also what users expect of an OAuth popup.
    window.makeKeyAndOrderFront(None);
    // Report the actual content size after AppKit has applied the style mask
    // and frame conversion, not merely the numbers parsed from windowFeatures.
    let actual_content = window.contentRectForFrameRect(window.frame());

    let state = PopupState {
        url: url.clone(),
        window,
        opener_window: opener_window.as_ref().map(Weak::from),
        web: web.clone(),
        handler,
        observer,
    };
    POPUPS.with(|popups| popups.borrow_mut().insert(id, state));
    emit_popup_event(
        &events,
        id,
        "open",
        url,
        None,
        Some((actual_content.size.width, actual_content.size.height)),
    );
    Some(web)
}

/// Registers or removes old-style KVO for the popup webview title.
fn set_popup_observation(web: &AnyObject, observer: &KumikoPopupObserver, add: bool) {
    let key_path = NSString::from_str("title");
    // SAFETY: documented NSObject KVO registration. Removal uses the same
    // observer, key path and context as registration, before the webview and
    // observer are dropped.
    unsafe {
        if add {
            let _: () = msg_send![
                web,
                addObserver: observer,
                forKeyPath: &*key_path,
                options: NSKeyValueObservingOptions::New,
                context: popup_kvo_context()
            ];
        } else {
            let _: () = msg_send![
                web,
                removeObserver: observer,
                forKeyPath: &*key_path,
                context: popup_kvo_context()
            ];
        }
    }
}

/// Closes a popup through `performClose:`, the documented user-close path:
/// it consults `windowShouldClose:` exactly as the red close button does,
/// which makes it the automatable proxy of a user close. The close probe
/// may veto and defer the actual close; plain `close()` would bypass the
/// delegate and must never be used for a user-close simulation.
pub(super) fn close(id: usize) -> bool {
    let window = POPUPS.with(|popups| popups.borrow().get(&id).map(|state| state.window.clone()));
    let Some(window) = window else {
        return false;
    };
    // SAFETY: NSWindow's documented performClose: with no sender.
    unsafe {
        let _: () = msg_send![&*window, performClose: std::ptr::null::<AnyObject>()];
    }
    true
}

/// 500 ms matches the tab close-flow timeout: long enough for ordinary
/// beforeunload handlers, bounded enough that a hung page cannot wedge a
/// close. Popups need it in native because no browser-shell owner exists.
const CLOSE_TIMEOUT_NS: i64 = 500_000_000;

fn popup_parts(
    id: usize,
) -> Option<(
    Retained<NSWindow>,
    Retained<AnyObject>,
    Retained<KumikoPopupHandler>,
)> {
    POPUPS.with(|popups| {
        popups.borrow().get(&id).map(|state| {
            (
                state.window.clone(),
                state.web.clone(),
                state.handler.clone(),
            )
        })
    })
}

/// Starts the native self-contained close probe of one popup: guard, probe
/// and timeout. Called only from `windowShouldClose:`, which vetoes the close
/// and lets this flow decide asynchronously.
fn request_close(id: usize) {
    let Some((_window, web, handler)) = popup_parts(id) else {
        return;
    };
    let token = next_close_token();
    handler.ivars().close_token.set(Some(token));
    emit_popup_event(
        &handler.ivars().events,
        id,
        "closeprobe",
        web_url(&web),
        None,
        None,
    );
    close_probe::run_probe(&web, move |verdict| {
        close_probe_resolved(id, token, verdict)
    });
    dispatch2::DispatchQueue::main()
        .after(
            dispatch2::DispatchTime::NOW.time(CLOSE_TIMEOUT_NS),
            move || {
                close_timed_out(id, token);
            },
        )
        .ok();
}

/// A late probe answer is meaningful only while its token still owns the
/// popup's close decision.
fn close_probe_resolved(id: usize, token: u64, verdict: close_probe::ProbeVerdict) {
    let Some((_window, web, handler)) = popup_parts(id) else {
        return;
    };
    if handler.ivars().close_token.get() != Some(token) || handler.ivars().close_confirming.get() {
        return;
    }
    match verdict {
        close_probe::ProbeVerdict::Result { cancel: true, .. } => {
            present_close_confirmation(id, token, &web, &handler);
        }
        _ => approve_close(id, token),
    }
}

/// The probe never answered (a hung page): fail open to close, as the tab
/// close flow does. Superseded tokens and answered confirmations are ignored.
fn close_timed_out(id: usize, token: u64) {
    let Some((_window, _web, handler)) = popup_parts(id) else {
        return;
    };
    if handler.ivars().close_token.get() != Some(token) || handler.ivars().close_confirming.get() {
        return;
    }
    approve_close(id, token);
}

/// The opener-focus decision for a close that is about to be committed.
/// A popup that is key now owns the keyboard focus being returned; one that
/// was key when its user close began keeps that ownership through its own
/// close-confirmation alert. Closing a background popup must not reorder
/// browser windows or reactivate the app.
fn opener_restore_parts(id: usize) -> (bool, Option<Retained<NSWindow>>) {
    POPUPS.with(|popups| {
        let states = popups.borrow();
        let Some(state) = states.get(&id) else {
            return (false, None);
        };
        (
            state.window.isKeyWindow() || state.handler.ivars().restore_opener_on_close.get(),
            state
                .opener_window
                .as_ref()
                .and_then(|opener| opener.load()),
        )
    })
}

/// Move keyboard focus back just before the committed close. Doing it in this
/// order means AppKit never closes the key window, so it does not get a chance
/// to pick an arbitrary remaining window after the popup disappears. The close
/// is already approved at this point, so a close probe cannot be vetoed after
/// the focus handoff.
fn restore_opener_before_close(
    events: &ComponentContext,
    id: usize,
    parts: (bool, Option<Retained<NSWindow>>),
) {
    let (restore, opener) = parts;
    let visible = opener.as_ref().is_some_and(|opener| opener.isVisible());
    let key_before = opener.as_ref().is_some_and(|opener| opener.isKeyWindow());
    if restore
        && visible
        && let Some(opener) = opener.as_ref()
    {
        opener.makeKeyAndOrderFront(None);
    }
    let key_after = opener.as_ref().is_some_and(|opener| opener.isKeyWindow());
    let app_active =
        MainThreadMarker::new().is_some_and(|mtm| NSApplication::sharedApplication(mtm).isActive());
    events.emit(
        "popupWindow",
        json!({
            "id": id,
            "phase": "focusrestore",
            "count": popup_count(),
            "restoreOpener": restore,
            "openerCaptured": opener.is_some(),
            "openerVisible": visible,
            "openerKeyBefore": key_before,
            "openerKey": key_after,
            "appActive": app_active,
        }),
    );
}

/// Ends the guard and closes through plain `close()`: documented to skip
/// `windowShouldClose:`, so approval cannot veto itself. `windowWillClose:`
/// then runs the ordinary teardown.
fn approve_close(id: usize, token: u64) {
    let Some((window, _web, handler)) = popup_parts(id) else {
        return;
    };
    if handler.ivars().close_token.get() != Some(token) {
        return;
    }
    handler.ivars().close_token.set(None);
    let restore = opener_restore_parts(id);
    restore_opener_before_close(&handler.ivars().events, id, restore);
    window.close();
}

/// Generic browser-owned confirmation. The page's `returnValue` text is never
/// shown anywhere: it is legacy, untrusted and often blank or misleading.
fn present_close_confirmation(
    id: usize,
    token: u64,
    web: &AnyObject,
    handler: &KumikoPopupHandler,
) {
    let mtm = MainThreadMarker::new().expect("popup close confirmation runs on the main thread");
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str("Leave this page?"));
    alert.setInformativeText(&NSString::from_str(
        "This page may have unsaved changes. If you leave now, those changes may be lost.",
    ));
    alert.addButtonWithTitle(&NSString::from_str("Stay"));
    alert.addButtonWithTitle(&NSString::from_str("Leave"));
    handler.ivars().close_confirming.set(true);
    *handler.ivars().close_alert.borrow_mut() = Some(alert.clone());
    emit_popup_event(
        &handler.ivars().events,
        id,
        "closeconfirm",
        web_url(web),
        None,
        None,
    );
    super::dialogs::present_without_test_dismissal(&alert, web, move |response| {
        close_confirmation_answered(id, token, response == NSAlertSecondButtonReturn);
    });
}

fn close_confirmation_answered(id: usize, token: u64, leave: bool) {
    let Some((_window, _web, handler)) = popup_parts(id) else {
        return;
    };
    if !handler.ivars().close_confirming.get() {
        return;
    }
    handler.ivars().close_confirming.set(false);
    *handler.ivars().close_alert.borrow_mut() = None;
    if leave {
        approve_close(id, token);
    } else if handler.ivars().close_token.get() == Some(token) {
        // Stay: end the guard exactly once and leave the popup untouched.
        handler.ivars().close_token.set(None);
    }
}

/// Answers a presented close confirmation through its real buttons, so the
/// ordinary completion path runs. Harness-only affordance (like `close`):
/// production browser chrome never answers for the user, and without a
/// pending confirmation this is a no-op.
pub(super) fn answer_close(id: usize, leave: bool) -> bool {
    let alert = POPUPS.with(|popups| {
        popups
            .borrow()
            .get(&id)
            .and_then(|state| state.handler.ivars().close_alert.borrow().clone())
    });
    let Some(alert) = alert else {
        return false;
    };
    // SAFETY: NSAlert's documented buttons array, NSArray's objectAtIndex: and
    // NSControl's performClick:. Buttons are Stay at 0 and Leave at 1 in the
    // order they were added. The click drives the real dismissal path.
    unsafe {
        let buttons: *mut AnyObject = msg_send![&*alert, buttons];
        if buttons.is_null() {
            return false;
        }
        let index: usize = if leave { 1 } else { 0 };
        let button: *mut AnyObject = msg_send![buttons, objectAtIndex: index];
        if button.is_null() {
            return false;
        }
        let _: () = msg_send![button, performClick: button];
    }
    true
}

/// Detaches the object graph and removes the registry's strong ownership.
/// The final release is deferred one main-queue turn so a delegate callback
/// cannot deallocate the window or webview underneath AppKit/WebKit.
fn teardown(id: usize, close_window: bool) {
    let state = POPUPS.with(|popups| popups.borrow_mut().remove(&id));
    let Some(state) = state else { return };
    let events = state.handler.ivars().events.clone();
    let url = state.url.clone();

    // SAFETY: breaks delegate/KVO edges before ownership is released. Popup
    // creation never adds a script-message handler. WebKit's copied window.open
    // configuration can inherit the parent's user-content-controller chain,
    // but that chain is shared configuration state rather than a popup-owned
    // cycle and must not be mutated here.
    unsafe {
        set_popup_observation(&state.web, &state.observer, false);
        let _: () = msg_send![&state.web, stopLoading];
        let _: () = msg_send![&state.web, setNavigationDelegate: std::ptr::null::<AnyObject>()];
        let _: () = msg_send![&state.web, setUIDelegate: std::ptr::null::<AnyObject>()];
        let _: () = msg_send![&*state.window, setDelegate: std::ptr::null::<AnyObject>()];
        let _: () = msg_send![&state.web, removeFromSuperview];
    }
    state.window.setContentView(None);
    if close_window {
        state.window.close();
    }

    emit_popup_event(&events, id, "close", url, None, None);

    let mtm = MainThreadMarker::new().expect("popup teardown runs on the main thread");
    let pending = dispatch2::MainThreadBound::new(state, mtm);
    dispatch2::DispatchQueue::main().exec_async(move || {
        let mtm = MainThreadMarker::new().expect("main queue");
        drop(pending.into_inner(mtm));
    });
}
