//! Process-wide WKWebExtension wiring for kumiko.
//!
//! This milestone-1 slice deliberately exposes only a test hook: the focused
//! real-macOS harness points `KUMIKO_WEBEXTENSION_TEST_FIXTURE` at a tiny MV3
//! package before native component registration. Production package
//! management, consent, enablement, and UI state are milestone-2+ work.

use std::{
    cell::{Cell, RefCell},
    ffi::{CStr, c_char},
    path::Path,
    rc::Rc,
    sync::mpsc,
};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use nsh_core::prelude::*;
use objc2::{
    ClassType, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, ffi, msg_send,
    rc::{Allocated, Retained, Weak},
    runtime::{AnyClass, AnyObject, AnyProtocol, Bool, Sel},
    sel,
};
use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol, NSString, NSURL, NSUUID};
use serde_json::json;

use crate::webview::{class, webkit};

const TEST_FIXTURE_ENV: &str = "KUMIKO_WEBEXTENSION_TEST_FIXTURE";
const TEST_CONTROLLER_IDENTIFIER: &str = "76B6C24E-5F5E-4D64-9E4F-3357511221DB";
const TEST_EXTENSION_IDENTIFIER: &str = "B81D9F22-F1B8-4CC6-9C79-A1AE9F3B2410";
const TEST_EXTENSION_ORIGIN: &str = "webkit-extension://b81d9f22-f1b8-4cc6-9c79-a1ae9f3b2410/";
const GRANTED_EXPLICITLY: isize = 3;
pub(crate) const TAB_CHANGED_LOADING: usize = 1 << 1;
pub(crate) const TAB_CHANGED_TITLE: usize = 1 << 7;
pub(crate) const TAB_CHANGED_URL: usize = 1 << 8;

fn web_extension_available() -> bool {
    webkit()
        && [
            c"WKWebExtension",
            c"WKWebExtensionContext",
            c"WKWebExtensionController",
            c"WKWebExtensionControllerConfiguration",
        ]
        .iter()
        .all(|name| class(name).is_some())
}

struct TabRegistry {
    tabs: RefCell<Vec<Weak<KumikoExtensionTab>>>,
    active: RefCell<Weak<KumikoExtensionTab>>,
    next_sequence: Cell<u64>,
}

impl TabRegistry {
    fn new() -> Self {
        Self {
            tabs: RefCell::new(Vec::new()),
            active: RefCell::new(Weak::default()),
            next_sequence: Cell::new(0),
        }
    }

    fn live_tabs(&self) -> Vec<Retained<KumikoExtensionTab>> {
        let mut tabs = self.tabs.borrow_mut();
        tabs.retain(|tab| tab.load().is_some());
        tabs.iter().filter_map(Weak::load).collect()
    }

    /// Live tabs in browser-model order. `order_key` is the browser shell's
    /// ordering input (kumiko's vertical-list order); registration order is
    /// only the deterministic fallback for components that did not supply one.
    fn ordered_tabs(&self) -> Vec<Retained<KumikoExtensionTab>> {
        let mut tabs = self.live_tabs();
        tabs.sort_by(|left, right| {
            left.ivars()
                .order_key
                .get()
                .total_cmp(&right.ivars().order_key.get())
                .then_with(|| {
                    left.ivars()
                        .registration_sequence
                        .get()
                        .cmp(&right.ivars().registration_sequence.get())
                })
        });
        tabs
    }

    fn active_tab(&self) -> Option<Retained<KumikoExtensionTab>> {
        self.active.borrow().load()
    }

    fn is_active(&self, tab: &KumikoExtensionTab) -> bool {
        self.active
            .borrow()
            .load()
            .is_some_and(|active| std::ptr::eq(&*active, tab))
    }

    /// Clears `tab` as the active adapter, returning whether it was active.
    fn clear_active(&self, tab: &Retained<KumikoExtensionTab>) -> bool {
        let is_active = self.is_active(tab);
        if is_active {
            *self.active.borrow_mut() = Weak::default();
        }
        is_active
    }

    fn position(&self, needle: &KumikoExtensionTab) -> usize {
        self.ordered_tabs()
            .iter()
            .position(|tab| std::ptr::eq(&**tab, needle))
            .unwrap_or(usize::MAX)
    }

    fn register(&self, tab: &Retained<KumikoExtensionTab>) {
        let sequence = self.next_sequence.get() + 1;
        self.next_sequence.set(sequence);
        tab.ivars().registration_sequence.set(sequence);
        self.tabs.borrow_mut().push(Weak::from(tab));
    }

    fn unregister(&self, tab: &Retained<KumikoExtensionTab>) {
        self.clear_active(tab);
        self.tabs.borrow_mut().retain(|candidate| {
            candidate
                .load()
                .is_none_or(|live| !std::ptr::eq(&*live, &**tab))
        });
    }
}

pub struct KumikoExtensionWindowIvars {
    registry: Rc<TabRegistry>,
}

define_class!(
    /// The one logical browser window exposed to extension contexts.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = KumikoExtensionWindowIvars]
    #[name = "KumikoWebExtensionWindow"]
    pub(crate) struct KumikoExtensionWindow;

    unsafe impl NSObjectProtocol for KumikoExtensionWindow {}

    impl KumikoExtensionWindow {
        #[unsafe(method_id(tabsForWebExtensionContext:))]
        fn tabs_for_context(
            &self,
            _context: &AnyObject,
        ) -> Retained<NSArray<KumikoExtensionTab>> {
            let tabs = self.ivars().registry.ordered_tabs();
            NSArray::from_retained_slice(&tabs)
        }

        #[unsafe(method_id(activeTabForWebExtensionContext:))]
        fn active_tab_for_context(
            &self,
            _context: &AnyObject,
        ) -> Option<Retained<KumikoExtensionTab>> {
            self.ivars().registry.active_tab()
        }

        #[unsafe(method(windowTypeForWebExtensionContext:))]
        fn window_type_for_context(&self, _context: &AnyObject) -> isize {
            0
        }

        #[unsafe(method(windowStateForWebExtensionContext:))]
        fn window_state_for_context(&self, _context: &AnyObject) -> isize {
            0
        }

        #[unsafe(method(isPrivateForWebExtensionContext:))]
        fn is_private_for_context(&self, _context: &AnyObject) -> Bool {
            Bool::NO
        }
    }
);

impl KumikoExtensionWindow {
    fn new(mtm: MainThreadMarker, registry: Rc<TabRegistry>) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(KumikoExtensionWindowIvars { registry });
        // SAFETY: NSObject's designated initializer on a newly allocated object.
        unsafe { msg_send![super(this), init] }
    }
}

pub struct KumikoExtensionTabIvars {
    web: Weak<AnyObject>,
    window: Retained<KumikoExtensionWindow>,
    registry: Rc<TabRegistry>,
    controller: Retained<AnyObject>,
    order_key: Cell<f64>,
    browser_active: Cell<bool>,
    registration_sequence: Cell<u64>,
}

define_class!(
    /// One normal-browser webview exposed as a read-only extension tab.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = KumikoExtensionTabIvars]
    #[name = "KumikoWebExtensionTab"]
    pub(crate) struct KumikoExtensionTab;

    unsafe impl NSObjectProtocol for KumikoExtensionTab {}

    impl KumikoExtensionTab {
        #[unsafe(method_id(windowForWebExtensionContext:))]
        fn window_for_context(
            &self,
            _context: &AnyObject,
        ) -> Option<Retained<KumikoExtensionWindow>> {
            Some(self.ivars().window.clone())
        }

        #[unsafe(method(indexInWindowForWebExtensionContext:))]
        fn index_in_window_for_context(&self, _context: &AnyObject) -> usize {
            self.ivars().registry.position(self)
        }

        #[unsafe(method_id(webViewForWebExtensionContext:))]
        fn web_view_for_context(&self, _context: &AnyObject) -> Option<Retained<AnyObject>> {
            self.ivars().web.load()
        }

        #[unsafe(method_id(titleForWebExtensionContext:))]
        fn title_for_context(&self, _context: &AnyObject) -> Option<Retained<NSString>> {
            self.ivars().web.load().and_then(|web| {
                // SAFETY: the weak reference is to this tab's WKWebView, whose
                // title getter is documented public API.
                unsafe { msg_send![&web, title] }
            })
        }

        #[unsafe(method_id(urlForWebExtensionContext:))]
        fn url_for_context(&self, _context: &AnyObject) -> Option<Retained<NSURL>> {
            self.ivars().web.load().and_then(|web| {
                // SAFETY: WKWebView's documented URL getter.
                unsafe { msg_send![&web, URL] }
            })
        }

        #[unsafe(method(isLoadingCompleteForWebExtensionContext:))]
        fn is_loading_complete_for_context(&self, _context: &AnyObject) -> Bool {
            let Some(web) = self.ivars().web.load() else {
                return Bool::YES;
            };
            // SAFETY: WKWebView's documented isLoading getter.
            let loading: Bool = unsafe { msg_send![&web, isLoading] };
            Bool::new(!loading.as_bool())
        }

        #[unsafe(method(isSelectedForWebExtensionContext:))]
        fn is_selected_for_context(&self, _context: &AnyObject) -> Bool {
            Bool::new(
                self.ivars()
                    .registry
                    .active_tab()
                    .is_some_and(|active| std::ptr::eq(&*active, self)),
            )
        }
    }
);

impl KumikoExtensionTab {
    fn new(
        mtm: MainThreadMarker,
        web: &AnyObject,
        window: &Retained<KumikoExtensionWindow>,
        registry: Rc<TabRegistry>,
        controller: &Retained<AnyObject>,
        order_key: f64,
        browser_active: bool,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(KumikoExtensionTabIvars {
            web: Weak::new(web),
            window: window.clone(),
            registry,
            controller: controller.clone(),
            order_key: Cell::new(order_key),
            browser_active: Cell::new(browser_active),
            registration_sequence: Cell::new(0),
        });
        // SAFETY: NSObject's designated initializer on a newly allocated object.
        unsafe { msg_send![super(this), init] }
    }
}

pub struct KumikoExtensionControllerDelegateIvars {
    window: Weak<KumikoExtensionWindow>,
}

define_class!(
    /// Duck-typed controller delegate. `WKWebExtensionControllerDelegate` is
    /// absent from the Objective-C runtime protocol table on macOS 15.4+, so
    /// WebKit's optional-method lookup is satisfied by these exact selectors.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = KumikoExtensionControllerDelegateIvars]
    #[name = "KumikoWebExtensionControllerDelegate"]
    pub(crate) struct KumikoExtensionControllerDelegate;

    unsafe impl NSObjectProtocol for KumikoExtensionControllerDelegate {}

    impl KumikoExtensionControllerDelegate {
        #[unsafe(method_id(webExtensionController:openWindowsForExtensionContext:))]
        fn open_windows_for_context(
            &self,
            _controller: &AnyObject,
            _context: &AnyObject,
        ) -> Retained<NSArray<KumikoExtensionWindow>> {
            let windows: Vec<_> = self.ivars().window.load().into_iter().collect();
            NSArray::from_retained_slice(&windows)
        }

        #[unsafe(method_id(webExtensionController:focusedWindowForExtensionContext:))]
        fn focused_window_for_context(
            &self,
            _controller: &AnyObject,
            _context: &AnyObject,
        ) -> Option<Retained<KumikoExtensionWindow>> {
            self.ivars().window.load()
        }
    }
);

impl KumikoExtensionControllerDelegate {
    fn new(mtm: MainThreadMarker, window: &Retained<KumikoExtensionWindow>) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(KumikoExtensionControllerDelegateIvars {
            window: Weak::from(window),
        });
        // SAFETY: NSObject's designated initializer on a newly allocated object.
        unsafe { msg_send![super(this), init] }
    }
}

struct FixtureState {
    path: String,
    phase: &'static str,
    detail: String,
    permissions: Vec<String>,
    match_patterns: Vec<String>,
    injected_content: bool,
    errors: Vec<String>,
    extension: Option<Retained<AnyObject>>,
    context: Option<Retained<AnyObject>>,
}

impl FixtureState {
    fn loading(path: String) -> Self {
        Self {
            path,
            phase: "loading",
            detail: String::new(),
            permissions: Vec::new(),
            match_patterns: Vec::new(),
            injected_content: false,
            errors: Vec::new(),
            extension: None,
            context: None,
        }
    }

    fn missing() -> Self {
        Self::loading(String::new())
    }
}

struct ExtensionRuntime {
    configuration: Retained<AnyObject>,
    controller: Retained<AnyObject>,
    window: Retained<KumikoExtensionWindow>,
    delegate: Retained<KumikoExtensionControllerDelegate>,
    registry: Rc<TabRegistry>,
    fixture: FixtureState,
}

thread_local! {
    static EXTENSION_RUNTIME: RefCell<Option<ExtensionRuntime>> = const { RefCell::new(None) };
}

fn adopt_protocol(cls: &'static AnyClass, protocol_name: &'static CStr) -> bool {
    let Some(protocol) = AnyProtocol::get(protocol_name) else {
        return false;
    };
    if cls.conforms_to(protocol) {
        return true;
    }
    // SAFETY: the class is fully registered before use, the protocol is a
    // live runtime object, and this happens once on the main thread before
    // instances are created. The const cast is required by the runtime C API.
    let added =
        unsafe { ffi::class_addProtocol(cls as *const AnyClass as *mut AnyClass, protocol) };
    added.as_bool() || cls.conforms_to(protocol)
}

fn adopt_webextension_protocols() -> (bool, bool) {
    (
        adopt_protocol(KumikoExtensionTab::class(), c"WKWebExtensionTab"),
        adopt_protocol(KumikoExtensionWindow::class(), c"WKWebExtensionWindow"),
    )
}

fn ensure_runtime() -> Result<(), String> {
    if EXTENSION_RUNTIME.with(|slot| slot.borrow().is_some()) {
        return Ok(());
    }
    let Some(mtm) = MainThreadMarker::new() else {
        return Err("WKWebExtension setup must run on the main thread".into());
    };
    if !web_extension_available() {
        return Err("WKWebExtension is unavailable on this macOS version".into());
    }
    let (tab_protocol, window_protocol) = adopt_webextension_protocols();
    if !tab_protocol || !window_protocol {
        return Err("WKWebExtension tab/window runtime protocols are unavailable".into());
    }

    // SAFETY: every selector below is documented public WKWebExtension API,
    // reached dynamically only after the macOS 15.4 classes were found. All
    // objects live and are used on the main thread.
    unsafe {
        let uuid = NSUUID::from_string(&NSString::from_str(TEST_CONTROLLER_IDENTIFIER))
            .ok_or_else(|| "test controller identifier is not a valid UUID".to_owned())?;
        let configuration: Option<Retained<AnyObject>> = msg_send![
            class(c"WKWebExtensionControllerConfiguration").expect("checked above"),
            configurationWithIdentifier: &*uuid
        ];
        let Some(configuration) = configuration else {
            return Err("WKWebExtensionControllerConfiguration could not be created".into());
        };
        let alloc: Allocated<AnyObject> = msg_send![
            class(c"WKWebExtensionController").expect("checked above"),
            alloc
        ];
        let controller: Retained<AnyObject> =
            msg_send![alloc, initWithConfiguration: &*configuration];

        let registry = Rc::new(TabRegistry::new());
        let window = KumikoExtensionWindow::new(mtm, registry.clone());
        let delegate = KumikoExtensionControllerDelegate::new(mtm, &window);
        let _: () = msg_send![&controller, setDelegate: &*delegate];
        let _: () = msg_send![&controller, didOpenWindow: &*window];
        let _: () = msg_send![&controller, didFocusWindow: &*window];

        EXTENSION_RUNTIME.with(|slot| {
            *slot.borrow_mut() = Some(ExtensionRuntime {
                configuration,
                controller,
                window,
                delegate,
                registry,
                fixture: FixtureState::missing(),
            });
        });
    }
    Ok(())
}

fn validate_fixture_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("fixture path is empty".into());
    }
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err("fixture path must be absolute".into());
    }
    if !path.is_dir() {
        return Err("fixture path is not a directory".into());
    }
    if !path.join("manifest.json").is_file() {
        return Err("fixture has no manifest.json".into());
    }
    Ok(())
}

fn run_on_main<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: Send + FnOnce() -> Result<T, String> + 'static,
{
    if MainThreadMarker::new().is_some() {
        return work();
    }
    let (sender, receiver) = mpsc::channel();
    DispatchQueue::main().exec_async(move || {
        let _ = sender.send(work());
    });
    receiver
        .recv()
        .map_err(|error| format!("main-thread extension action did not complete: {error}"))?
}

fn object_description(object: &AnyObject) -> String {
    // SAFETY: every NSObject implements description.
    let description: Retained<NSString> = unsafe { msg_send![object, description] };
    description.to_string()
}

/// Reads the objects of an NSArray as retained objects.
///
/// # Safety
///
/// `array` must be a live NSArray on the main thread.
unsafe fn array_objects(array: &AnyObject) -> Vec<Retained<AnyObject>> {
    // SAFETY: documented NSArray count/objectAtIndex: messages.
    unsafe {
        let count: usize = msg_send![array, count];
        (0..count)
            .filter_map(|index| msg_send![array, objectAtIndex: index])
            .collect()
    }
}

/// Reads the objects of an NSSet as retained objects.
///
/// # Safety
///
/// `set` must be a live NSSet on the main thread.
unsafe fn set_objects(set: &AnyObject) -> Vec<Retained<AnyObject>> {
    // SAFETY: documented NSSet allObjects.
    let array: Option<Retained<AnyObject>> = unsafe { msg_send![set, allObjects] };
    array
        .as_deref()
        .map_or_else(Vec::new, |array| unsafe { array_objects(array) })
}

/// Grants every permission WebKit parsed from the fixture manifest.
///
/// # Safety
///
/// `extension_object` and `context` must be live WKWebExtension/
/// WKWebExtensionContext objects on the main thread.
unsafe fn grant_requested_permissions(
    extension_object: &AnyObject,
    context: &AnyObject,
) -> Vec<String> {
    // SAFETY: documented WKWebExtension/WKWebExtensionContext APIs. The
    // objects are permission NSString instances.
    unsafe {
        let requested: Option<Retained<AnyObject>> =
            msg_send![extension_object, requestedPermissions];
        let Some(requested) = requested else {
            return Vec::new();
        };
        let permissions = set_objects(&requested);
        for permission in &permissions {
            let _: () = msg_send![
                context,
                setPermissionStatus: GRANTED_EXPLICITLY,
                forPermission: &**permission
            ];
        }
        permissions
            .iter()
            .map(|object| object_description(object))
            .collect()
    }
}

/// Grants every requested host match pattern, including declarative
/// content-script matches, as the milestone-0 fixture requires.
///
/// # Safety
///
/// `extension_object` and `context` must be live WKWebExtension/
/// WKWebExtensionContext objects on the main thread.
unsafe fn grant_requested_match_patterns(
    extension_object: &AnyObject,
    context: &AnyObject,
) -> Vec<String> {
    // SAFETY: documented WKWebExtension/WKWebExtensionContext APIs. The
    // objects are WKWebExtensionMatchPattern instances.
    unsafe {
        let requested: Option<Retained<AnyObject>> =
            msg_send![extension_object, allRequestedMatchPatterns];
        let Some(requested) = requested else {
            return Vec::new();
        };
        let patterns = set_objects(&requested);
        let mut strings = Vec::new();
        for pattern in &patterns {
            let _: () = msg_send![
                context,
                setPermissionStatus: GRANTED_EXPLICITLY,
                forMatchPattern: &**pattern
            ];
            let string: Option<Retained<NSString>> = msg_send![&**pattern, string];
            strings.push(string.map_or_else(|| object_description(pattern), |s| s.to_string()));
        }
        strings.sort();
        strings
    }
}

/// Creates, grants and loads the fixture context.
///
/// # Safety
///
/// `controller` and `extension_object` must be live public WKWebExtension
/// objects on the main thread.
unsafe fn load_fixture_context(
    controller: &AnyObject,
    extension_object: &AnyObject,
) -> Result<
    (
        Retained<AnyObject>,
        Vec<String>,
        Vec<String>,
        bool,
        Vec<String>,
    ),
    String,
> {
    // SAFETY: documented public WKWebExtensionContext and controller APIs.
    unsafe {
        let context: Retained<AnyObject> = msg_send![
            class(c"WKWebExtensionContext").ok_or_else(|| "WKWebExtensionContext missing".to_owned())?,
            contextForExtension: extension_object
        ];
        let _: () = msg_send![
            &context,
            setUniqueIdentifier: &*NSString::from_str(TEST_EXTENSION_IDENTIFIER)
        ];
        if let Some(base_url) = NSURL::URLWithString(&NSString::from_str(TEST_EXTENSION_ORIGIN)) {
            let _: () = msg_send![&context, setBaseURL: &*base_url];
        }
        let permissions = grant_requested_permissions(extension_object, &context);
        let match_patterns = grant_requested_match_patterns(extension_object, &context);

        let mut error: Option<Retained<NSError>> = None;
        let loaded: Bool = msg_send![
            controller,
            loadExtensionContext: &*context,
            error: Some(&mut error)
        ];
        if !loaded.as_bool() {
            return Err(error.map_or_else(
                || "loadExtensionContext failed".to_owned(),
                |error| error.localizedDescription().to_string(),
            ));
        }

        let probe_url = NSURL::URLWithString(&NSString::from_str("http://127.0.0.1/probe"));
        let injected_content = probe_url.is_some_and(|url| {
            let injected: Bool = msg_send![&context, hasInjectedContentForURL: &*url];
            injected.as_bool()
        });
        let context_errors: Option<Retained<AnyObject>> = msg_send![&context, errors];
        let errors = context_errors.as_deref().map_or_else(Vec::new, |errors| {
            array_objects(errors)
                .iter()
                .map(|error| object_description(error))
                .collect()
        });
        Ok((
            context,
            permissions,
            match_patterns,
            injected_content,
            errors,
        ))
    }
}

/// Replays the live browser-window/tab state into a newly loaded context.
/// Controller-level `didOpen*` calls made before this context existed only
/// broadcast to contexts loaded at that moment, so a context that finishes
/// loading after a webview registered would otherwise have an empty tab set.
///
/// # Safety
///
/// `context` must be a live loaded WKWebExtensionContext on the main thread.
unsafe fn sync_context_tab_state(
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
unsafe fn close_context_tab_state(context: &AnyObject, registry: &TabRegistry) {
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

/// Unloads the currently loaded fixture context, first notifying it of the
/// registered tabs it is losing. If WebKit refuses the unload, the same state
/// is replayed so failure does not leave a half-empty context.
fn unload_fixture_context(runtime: &mut ExtensionRuntime) -> Result<(), String> {
    let Some(context) = runtime.fixture.context.clone() else {
        return Ok(());
    };
    // SAFETY: main-thread public WKWebExtension objects and documented
    // context/controller lifecycle APIs.
    unsafe {
        close_context_tab_state(&context, &runtime.registry);
        let mut error: Option<Retained<NSError>> = None;
        let unloaded: Bool = msg_send![
            &runtime.controller,
            unloadExtensionContext: &*context,
            error: Some(&mut error)
        ];
        if !unloaded.as_bool() {
            sync_context_tab_state(&context, &runtime.window, &runtime.registry);
            return Err(error.map_or_else(
                || "unloadExtensionContext failed".to_owned(),
                |error| error.localizedDescription().to_string(),
            ));
        }
    }
    runtime.fixture.context = None;
    runtime.fixture.extension = None;
    runtime.fixture.phase = "unloaded";
    runtime.fixture.detail = String::new();
    Ok(())
}

fn finish_fixture_load(extension_ptr: *mut AnyObject, error_ptr: *mut AnyObject) {
    // SAFETY: WebKit's completion contract passes either a live autoreleased
    // extension object or null, and either a live autoreleased error or null,
    // on the main thread. Retaining the extension makes it safe to store.
    let (extension, error) = unsafe {
        (
            Retained::retain(extension_ptr),
            error_ptr.as_ref().map(object_description),
        )
    };
    EXTENSION_RUNTIME.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(runtime) = slot.as_mut() else {
            return;
        };
        if let Some(error) = error {
            runtime.fixture.phase = "error";
            runtime.fixture.detail = error;
            return;
        }
        let Some(extension) = extension else {
            runtime.fixture.phase = "error";
            runtime.fixture.detail = "WKWebExtension loading returned no extension".into();
            return;
        };
        // SAFETY: main-thread objects of the checked dynamic classes.
        match unsafe { load_fixture_context(&runtime.controller, &extension) } {
            Ok((context, permissions, match_patterns, injected_content, errors)) => {
                // SAFETY: the context has just been loaded on the main thread.
                unsafe {
                    sync_context_tab_state(&context, &runtime.window, &runtime.registry);
                }
                runtime.fixture.phase = "loaded";
                runtime.fixture.detail = String::new();
                runtime.fixture.permissions = permissions;
                runtime.fixture.match_patterns = match_patterns;
                runtime.fixture.injected_content = injected_content;
                runtime.fixture.errors = errors;
                runtime.fixture.context = Some(context);
                runtime.fixture.extension = Some(extension);
            }
            Err(error) => {
                runtime.fixture.phase = "error";
                runtime.fixture.detail = error;
                runtime.fixture.extension = Some(extension);
            }
        }
    });
}

fn start_fixture_load(path: String) -> Result<(), String> {
    validate_fixture_path(&path)?;
    ensure_runtime()?;
    EXTENSION_RUNTIME.with(|slot| {
        let mut slot = slot.borrow_mut();
        let runtime = slot
            .as_mut()
            .expect("ensure_runtime leaves the runtime initialized");
        if matches!(runtime.fixture.phase, "loading" | "loaded") && runtime.fixture.path == path {
            return Ok::<(), String>(());
        }
        unload_fixture_context(runtime)?;
        runtime.fixture = FixtureState::loading(path.clone());
        Ok::<(), String>(())
    })?;

    let url = NSURL::fileURLWithPath(&NSString::from_str(&path));
    let completion = RcBlock::new(move |extension: *mut AnyObject, error: *mut AnyObject| {
        finish_fixture_load(extension, error);
    });
    // SAFETY: documented public +[WKWebExtension
    // extensionWithResourceBaseURL:completionHandler:], on the main thread,
    // with a file URL and a copied completion block.
    unsafe {
        let _: () = msg_send![
            class(c"WKWebExtension").expect("checked during runtime setup"),
            extensionWithResourceBaseURL: &*url,
            completionHandler: &*completion
        ];
    }
    Ok(())
}

pub(crate) fn test_fixture_configured() -> bool {
    std::env::var(TEST_FIXTURE_ENV).is_ok_and(|path| !path.trim().is_empty())
}

/// Initializes the milestone fixture before the webview prewarm chain when
/// the focused harness exported its path. Production extension loading is
/// intentionally not triggered without that test-only variable.
pub(crate) fn initialize_test_fixture_from_environment() {
    if !test_fixture_configured() {
        return;
    }
    let Ok(path) = std::env::var(TEST_FIXTURE_ENV) else {
        return;
    };
    if let Err(error) = run_on_main(move || start_fixture_load(path)) {
        log::error!("kumiko/extensions: fixture initialization failed: {error}");
    }
}

fn current_controller() -> Option<Retained<AnyObject>> {
    EXTENSION_RUNTIME.with(|slot| {
        slot.borrow()
            .as_ref()
            .map(|runtime| runtime.controller.clone())
    })
}

/// Attaches the process-wide controller to a normal persistent webview
/// configuration. Without a runtime this is a no-op, preserving the existing
/// prewarm/component behavior exactly.
pub(crate) fn attach_to_configuration(config: &AnyObject) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    let Some(controller) = current_controller() else {
        return;
    };
    // SAFETY: documented WKWebViewConfiguration.webExtensionController
    // (macOS 15.4+); both objects are main-thread objects and the dynamic
    // classes were availability-checked when the controller was created.
    unsafe {
        let _: () = msg_send![config, setWebExtensionController: &*controller];
    }
}

/// Whether `config` already carries this process's active controller. If no
/// controller exists, any prewarmed ordinary configuration remains suitable.
pub(crate) fn configuration_matches_controller(config: &AnyObject) -> bool {
    let Some(controller) = current_controller() else {
        return true;
    };
    // SAFETY: documented WKWebViewConfiguration.webExtensionController.
    unsafe {
        let configured: Option<Retained<AnyObject>> = msg_send![config, webExtensionController];
        configured.is_some_and(|configured| std::ptr::eq(&*configured, &*controller))
    }
}

/// Marks `tab` active because the browser shell said so. Activation is never
/// inferred from registration order: the native component receives kumiko's
/// selection as a prop, and this is the only path that emits activation.
fn activate_tab(runtime: &ExtensionRuntime, tab: &Retained<KumikoExtensionTab>) {
    let previous = runtime.registry.active_tab();
    if previous
        .as_ref()
        .is_some_and(|previous| std::ptr::eq(&**previous, &**tab))
    {
        return;
    }
    *runtime.registry.active.borrow_mut() = Weak::from(tab);

    // SAFETY: documented controller lifecycle method. WebKit's activation
    // path itself reevaluates selection/highlighting from the tab adapter;
    // with kumiko's single logical window a separate select/deselect pair
    // would only duplicate those events.
    unsafe {
        if let Some(previous_tab) = previous.as_ref() {
            let _: () = msg_send![
                &runtime.controller,
                didActivateTab: &**tab,
                previousActiveTab: &**previous_tab
            ];
        } else {
            let _: () = msg_send![
                &runtime.controller,
                didActivateTab: &**tab,
                previousActiveTab: std::ptr::null::<AnyObject>()
            ];
        }
    }
}

/// Registers a normal-browser webview as one extension tab. Incognito views
/// intentionally never register, even in later milestone iterations.
pub(crate) fn register_tab(
    web: &AnyObject,
    incognito: bool,
    order_key: f64,
    browser_active: bool,
) -> Option<Retained<KumikoExtensionTab>> {
    if incognito {
        return None;
    }
    let mtm = MainThreadMarker::new()?;
    EXTENSION_RUNTIME.with(|slot| {
        let runtime = slot.borrow();
        let runtime = runtime.as_ref()?;
        let tab = KumikoExtensionTab::new(
            mtm,
            web,
            &runtime.window,
            runtime.registry.clone(),
            &runtime.controller,
            order_key,
            browser_active,
        );
        runtime.registry.register(&tab);
        // SAFETY: documented controller lifecycle method. The webview exists
        // and its configuration already carries this controller; registering
        // a nil/unassociated view would poison extension messaging state.
        unsafe {
            let _: () = msg_send![&runtime.controller, didOpenTab: &*tab];
        }
        if browser_active {
            activate_tab(runtime, &tab);
        }
        Some(tab)
    })
}

/// Unregisters a live tab adapter during component teardown.
pub(crate) fn unregister_tab(tab: &Retained<KumikoExtensionTab>) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        runtime.registry.unregister(tab);
        // SAFETY: documented controller lifecycle method; the window itself
        // remains open while this component closes. The adapter's owning
        // controller is used so a future second controller cannot cross-close
        // another profile's tab.
        unsafe {
            let _: () = msg_send![
                &tab.ivars().controller,
                didCloseTab: &**tab,
                windowIsClosing: Bool::NO
            ];
        }
    });
}

/// Applies the browser shell's active-tab signal to one registered adapter.
/// Activation is transition-based: a false edge never clears the old tab by
/// itself, because per-component delivery can otherwise invent a no-active-tab
/// state in the middle of one selection change. The old activation ends when
/// another true edge activates its replacement or when close unregisters it.
pub(crate) fn set_tab_active(tab: &Retained<KumikoExtensionTab>, active: bool) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        tab.ivars().browser_active.set(active);
        if active {
            activate_tab(runtime, tab);
        }
    });
}

/// Applies the browser shell's ordering key and emits the documented move
/// lifecycle message when it changes the live extension-visible position.
pub(crate) fn set_tab_order(tab: &Retained<KumikoExtensionTab>, order_key: f64) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        let old_position = runtime.registry.position(tab);
        tab.ivars().order_key.set(order_key);
        let new_position = runtime.registry.position(tab);
        if old_position == usize::MAX || new_position == usize::MAX || old_position == new_position
        {
            return;
        }
        // SAFETY: documented controller lifecycle method. The tab remains in
        // the same one logical window; `old_position` is the API's expected
        // pre-move index.
        unsafe {
            let _: () = msg_send![
                &runtime.controller,
                didMoveTab: &**tab,
                fromIndex: old_position,
                inWindow: &*runtime.window
            ];
        }
    });
}

/// Reports deduplicated URL/title/loading transitions for a webview's tab.
pub(crate) fn note_navigation_state(web: &AnyObject, properties: usize) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        if properties == 0 {
            return;
        }
        let Some(tab) = runtime.registry.live_tabs().into_iter().find(|tab| {
            tab.ivars()
                .web
                .load()
                .is_some_and(|candidate| std::ptr::eq(&*candidate, web))
        }) else {
            return;
        };
        // SAFETY: documented controller lifecycle method; these bits are the
        // public Loading, Title and URL values from WKWebExtensionTab.h.
        unsafe {
            let _: () = msg_send![
                &runtime.controller,
                didChangeTabProperties: properties,
                forTab: &*tab
            ];
        }
    });
}

fn encoding_string(types: *const c_char) -> String {
    if types.is_null() {
        return "missing".into();
    }
    // SAFETY: runtime method type strings are NUL-terminated and live for
    // the lifetime of the method/protocol.
    unsafe { CStr::from_ptr(types) }
        .to_string_lossy()
        .into_owned()
}

fn class_method_encoding(cls: &AnyClass, selector: Sel) -> String {
    // SAFETY: documented Objective-C runtime introspection on a live class.
    unsafe {
        let method = ffi::class_getInstanceMethod(cls, selector);
        if method.is_null() {
            return "missing".into();
        }
        encoding_string(ffi::method_getTypeEncoding(method))
    }
}

fn protocol_method_encoding(protocol: &AnyProtocol, selector: Sel) -> String {
    // SAFETY: documented Objective-C runtime introspection. These protocol
    // methods are optional instance methods.
    let description =
        unsafe { ffi::protocol_getMethodDescription(protocol, selector, Bool::NO, Bool::YES) };
    encoding_string(description.types)
}

/// Objective-C method type strings recorded by `class_addMethod` are compact
/// (`@@:@`), while protocol introspection carries layout offsets
/// (`@24@0:8@16`). The offsets are runtime metadata, not part of the ABI type
/// signature, so compare the type atoms rather than the decimal layout text.
fn normalized_encoding(encoding: &str) -> String {
    encoding
        .chars()
        .filter(|character| !character.is_ascii_digit())
        .collect()
}

fn signature_line(
    owner: &str,
    name: &str,
    cls: &AnyClass,
    protocol: Option<&AnyProtocol>,
    selector: Sel,
) -> String {
    let actual = class_method_encoding(cls, selector);
    let expected = protocol.map_or("protocol-unavailable".to_owned(), |protocol| {
        protocol_method_encoding(protocol, selector)
    });
    let conforms = protocol.map_or("duck-typed".to_owned(), |protocol| {
        cls.conforms_to(protocol).to_string()
    });
    let matches = protocol.map_or("duck-typed".to_owned(), |_| {
        (normalized_encoding(&actual) == normalized_encoding(&expected)).to_string()
    });
    format!(
        "{owner}.{name}: actual={actual} protocol={expected} match={matches} conforms={conforms}"
    )
}

fn signature_report() -> Vec<String> {
    let tab_protocol = AnyProtocol::get(c"WKWebExtensionTab");
    let window_protocol = AnyProtocol::get(c"WKWebExtensionWindow");
    let tab = KumikoExtensionTab::class();
    let window = KumikoExtensionWindow::class();
    let delegate = KumikoExtensionControllerDelegate::class();
    vec![
        signature_line(
            "tab",
            "windowForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(windowForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "indexInWindowForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(indexInWindowForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "webViewForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(webViewForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "titleForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(titleForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "urlForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(urlForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "isLoadingCompleteForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(isLoadingCompleteForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "isSelectedForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(isSelectedForWebExtensionContext:),
        ),
        signature_line(
            "window",
            "tabsForWebExtensionContext:",
            window,
            window_protocol,
            sel!(tabsForWebExtensionContext:),
        ),
        signature_line(
            "window",
            "activeTabForWebExtensionContext:",
            window,
            window_protocol,
            sel!(activeTabForWebExtensionContext:),
        ),
        signature_line(
            "window",
            "windowTypeForWebExtensionContext:",
            window,
            window_protocol,
            sel!(windowTypeForWebExtensionContext:),
        ),
        signature_line(
            "window",
            "windowStateForWebExtensionContext:",
            window,
            window_protocol,
            sel!(windowStateForWebExtensionContext:),
        ),
        signature_line(
            "window",
            "isPrivateForWebExtensionContext:",
            window,
            window_protocol,
            sel!(isPrivateForWebExtensionContext:),
        ),
        signature_line(
            "delegate",
            "webExtensionController:openWindowsForExtensionContext:",
            delegate,
            None,
            sel!(webExtensionController:openWindowsForExtensionContext:),
        ),
        signature_line(
            "delegate",
            "webExtensionController:focusedWindowForExtensionContext:",
            delegate,
            None,
            sel!(webExtensionController:focusedWindowForExtensionContext:),
        ),
    ]
}

fn tab_diagnostics(registry: &TabRegistry) -> Vec<serde_json::Value> {
    let active = registry.active_tab();
    registry
        .ordered_tabs()
        .iter()
        .enumerate()
        .map(|(index, tab)| {
            let order_key = tab.ivars().order_key.get();
            json!({
                "index": index,
                "orderKey": order_key.is_finite().then_some(order_key),
                "registrationSequence": tab.ivars().registration_sequence.get(),
                "browserActive": tab.ivars().browser_active.get(),
                "active": active
                    .as_ref()
                    .is_some_and(|active| std::ptr::eq(&**active, &**tab)),
                "webAlive": tab.ivars().web.load().is_some(),
            })
        })
        .collect()
}

fn status_json() -> String {
    let available = web_extension_available();
    EXTENSION_RUNTIME.with(|slot| {
        let runtime = slot.borrow();
        let Some(runtime) = runtime.as_ref() else {
            return json!({
                "available": available,
                "phase": if available { "uninitialized" } else { "unavailable" },
                "controllerDelegateProtocolPresent": AnyProtocol::get(c"WKWebExtensionControllerDelegate").is_some(),
            })
            .to_string();
        };
        let persistent: Bool = unsafe { msg_send![&runtime.configuration, isPersistent] };
        let active_tab = runtime.registry.active_tab();
        let active_tab_index = active_tab
            .as_ref()
            .map(|tab| runtime.registry.position(tab));
        json!({
            "available": available,
            "phase": runtime.fixture.phase,
            "detail": runtime.fixture.detail,
            "path": runtime.fixture.path,
            "controllerPersistent": persistent.as_bool(),
            "contextLoaded": runtime.fixture.context.is_some(),
            "extensionLoaded": runtime.fixture.extension.is_some(),
            "permissions": runtime.fixture.permissions,
            "matchPatterns": runtime.fixture.match_patterns,
            "injectedContentForLoopback": runtime.fixture.injected_content,
            "contextErrors": runtime.fixture.errors,
            "tabCount": runtime.registry.live_tabs().len(),
            "activeTabCount": usize::from(active_tab.is_some()),
            "activeTabIndex": active_tab_index,
            "tabs": tab_diagnostics(&runtime.registry),
            "windowPresent": true,
            "delegateWindowAlive": runtime.delegate.ivars().window.load().is_some(),
            "tabProtocolConforms": AnyProtocol::get(c"WKWebExtensionTab")
                .is_some_and(|protocol| KumikoExtensionTab::class().conforms_to(protocol)),
            "windowProtocolConforms": AnyProtocol::get(c"WKWebExtensionWindow")
                .is_some_and(|protocol| KumikoExtensionWindow::class().conforms_to(protocol)),
            "controllerDelegateProtocolPresent": AnyProtocol::get(c"WKWebExtensionControllerDelegate").is_some(),
            "signatures": signature_report(),
        })
        .to_string()
    })
}

/// Test-only extension diagnostics for the real-macOS milestone harness.
#[module]
pub struct Extensions;

#[module]
impl Extensions {
    /// A JSON snapshot of controller, fixture, adapter protocol and signature state.
    pub async fn test_status() -> Result<String, String> {
        run_on_main(|| Ok(status_json()))
    }
}

#[cfg(test)]
mod tests {
    use super::validate_fixture_path;

    #[test]
    fn fixture_path_rejects_empty_relative_and_missing_paths() {
        assert!(validate_fixture_path("").is_err());
        assert!(validate_fixture_path("relative/fixture").is_err());
        assert!(validate_fixture_path("/definitely/missing/kumiko-extension-fixture").is_err());
    }
}
