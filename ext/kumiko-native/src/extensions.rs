//! Process-wide WKWebExtension wiring for kumiko: the persistent production
//! controller, the user-consented local package lifecycle (inspect, install,
//! update, enable, disable, uninstall) and the adapter that maps kumiko's real
//! tab model onto WebKit's extension tab/window protocols.
//!
//! The fixture environment (`KUMIKO_WEBEXTENSION_TEST_FIXTURE`) keeps its M1
//! isolation: a fixed test controller UUID, a separate extension-store root
//! and the autoloaded fixture package. Without it this module is real product
//! surface with a persistent random controller UUID and native-owned records.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    ffi::{CStr, c_char},
    path::{Path, PathBuf},
    rc::Rc,
    sync::{Mutex, OnceLock, mpsc},
    time::{Duration, Instant},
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
use objc2_foundation::{
    NSArray, NSDictionary, NSError, NSObject, NSObjectProtocol, NSSet, NSString, NSURL, NSUUID,
};
use serde_json::json;

use crate::extension_store::{
    self, ExtensionRecord, ExtensionStore, InspectedExtension, Inspection,
};
use crate::webview::{class, webkit};

const TEST_FIXTURE_ENV: &str = "KUMIKO_WEBEXTENSION_TEST_FIXTURE";
const TEST_CONTROLLER_IDENTIFIER: &str = "76B6C24E-5F5E-4D64-9E4F-3357511221DB";
const TEST_EXTENSION_IDENTIFIER: &str = "B81D9F22-F1B8-4CC6-9C79-A1AE9F3B2410";
const TEST_EXTENSION_ORIGIN: &str = "webkit-extension://b81d9f22-f1b8-4cc6-9c79-a1ae9f3b2410/";
const GRANTED_EXPLICITLY: isize = 3;
const FRESH_CONTROLLER_SECONDS: f64 = 5.25;
const MAX_INSTALLS: usize = 32;
const TEST_STATE_DIR_ENV: &str = "KUMIKO_WEBEXTENSION_TEST_STATE_DIR";
const RESTART_PHASE_ENV: &str = "KUMIKO_WEBEXTENSION_RESTART_PHASE";
const RESTART_SENTINEL_ENV: &str = "KUMIKO_WEBEXTENSION_RESTART_SENTINEL";
const TEST_UNSUPPORTED_APIS_ENV: &str = "KUMIKO_WEBEXTENSION_TEST_UNSUPPORTED_APIS";
// Only entries empirically observed to become undefined on this WebKit are
// production-masked. `browser.runtime.openOptionsPage` and the unprefixed or
// incorrectly cased variants were measured as silently ignored, so they are
// deliberately absent rather than pretend masking.
const PRODUCTION_UNSUPPORTED_APIS: [&str; 2] = ["browser.action", "browser.commands"];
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

/// The error every extension-driven browser mutation is answered with.
/// Kumiko's extension integration is read-only by design: extension code can
/// observe the tab model but must never drive it. Simply omitting the mutation
/// methods of `WKWebExtensionTab` is not enough, because WebKit documents a
/// direct `WKWebView` fallback for the navigation/reload/zoom methods when the
/// adapter does not implement them — and this adapter vends its real web view
/// through `webViewForWebExtensionContext:`. Implementing them as explicit
/// denials closes that fallback: WebKit calls the method, the completion
/// handler answers with this error, the extension API promise rejects and the
/// browser is never touched.
fn mutation_denied_error() -> Retained<NSError> {
    // SAFETY: documented public NSError construction; the domain is a static
    // string and NSError copies it.
    NSError::new(1, &NSString::from_str("KumikoWebExtensionMutationDenied"))
}

/// Answers one mutation completion handler with the denial error. The
/// documented contract for these methods requires the completion handler to
/// be called exactly once.
fn deny_browser_mutation(completion: &block2::Block<dyn Fn(*mut AnyObject)>) {
    let error = mutation_denied_error();
    completion.call((&*error as *const NSError as *mut AnyObject,));
}

/// Answers the snapshot completion handler with no image and the denial
/// error. Capturing the visible tab is an exfiltration surface rather than a
/// mutation, but it is closed for the same reason: the documented fallback
/// would otherwise read pixel content straight out of the real web view.
fn deny_snapshot_capture(completion: &block2::Block<dyn Fn(*mut AnyObject, *mut AnyObject)>) {
    let error = mutation_denied_error();
    completion.call((
        std::ptr::null_mut(),
        &*error as *const NSError as *mut AnyObject,
    ));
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

        // Mutation surface: every one of these is answered with the denial
        // error and nothing else. Without these implementations WebKit would
        // fall back to driving the tab's web view directly (`loadRequest:`,
        // `reload`/`reloadFromOrigin`, `goBack`/`goForward`, `pageZoom`), so
        // the omission that looks inert in the other adapter methods is a
        // real browser-mutation leak here.
        #[unsafe(method(loadURL:forWebExtensionContext:completionHandler:))]
        fn load_url_for_context(
            &self,
            _url: &AnyObject,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            deny_browser_mutation(completion);
        }

        #[unsafe(method(reloadFromOrigin:forWebExtensionContext:completionHandler:))]
        fn reload_from_origin_for_context(
            &self,
            _from_origin: Bool,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            deny_browser_mutation(completion);
        }

        #[unsafe(method(goBackForWebExtensionContext:completionHandler:))]
        fn go_back_for_context(
            &self,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            deny_browser_mutation(completion);
        }

        #[unsafe(method(goForwardForWebExtensionContext:completionHandler:))]
        fn go_forward_for_context(
            &self,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            deny_browser_mutation(completion);
        }

        #[unsafe(method(setZoomFactor:forWebExtensionContext:completionHandler:))]
        fn set_zoom_factor_for_context(
            &self,
            _zoom_factor: f64,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            deny_browser_mutation(completion);
        }

        #[unsafe(method(takeSnapshotUsingConfiguration:forWebExtensionContext:completionHandler:))]
        fn take_snapshot_for_context(
            &self,
            _configuration: &AnyObject,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject, *mut AnyObject)>,
        ) {
            deny_snapshot_capture(completion);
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

struct LoadedExtension {
    /// The record this context was loaded for; kept so diagnostics can tell
    /// which package generation a live context belongs to.
    #[allow(dead_code)]
    record: ExtensionRecord,
    /// The package directory the context was loaded from.
    #[allow(dead_code)]
    package_dir: PathBuf,
    /// Retained for the context's lifetime: WebKit does not document whether
    /// a context strongly retains its extension object, and unloading must
    /// never leave a context whose extension was freed underneath it.
    #[allow(dead_code)]
    extension: Retained<AnyObject>,
    context: Retained<AnyObject>,
}

struct PendingExtensionLoad {
    record: ExtensionRecord,
    package_dir: PathBuf,
    generation: u64,
    extension: Option<Retained<AnyObject>>,
    reply: Option<mpsc::Sender<Result<(), String>>>,
    auto_finish: bool,
}

struct ExtensionRuntime {
    configuration: Retained<AnyObject>,
    controller: Retained<AnyObject>,
    controller_identifier: String,
    window: Retained<KumikoExtensionWindow>,
    delegate: Retained<KumikoExtensionControllerDelegate>,
    registry: Rc<TabRegistry>,
    fixture: FixtureState,
    created: Instant,
    next_generation: u64,
    loaded: HashMap<String, LoadedExtension>,
    pending: HashMap<String, PendingExtensionLoad>,
}

/// Native-owned extension persistence plus runtime load errors. The store is
/// process-global because the one normal-browser controller is process-global.
struct ExtensionServices {
    root: PathBuf,
    store: ExtensionStore,
    load_errors: HashMap<String, String>,
    /// Evidence of the most recent WebKit extension-data deletion, kept for
    /// the fixture harness's uninstall proof. In-memory only.
    last_data_deletion: Option<String>,
}

static SERVICES: OnceLock<Mutex<Result<ExtensionServices, String>>> = OnceLock::new();
static LIFECYCLE_LOCK: Mutex<()> = Mutex::new(());

fn random_uuid() -> Result<String, String> {
    use std::io::Read;
    let mut bytes = [0u8; 16];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .map_err(|error| format!("a random extension id could not be generated: {error}"))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    ))
}

fn nsh_json() -> Option<serde_json::Value> {
    include_str!("../../../nsh.json")
        .parse::<serde_json::Value>()
        .ok()
}

fn kumiko_app_id() -> String {
    nsh_json()
        .and_then(|manifest| manifest.get("id")?.as_str().map(str::to_owned))
        .unwrap_or_else(|| "com.example.kumiko".to_owned())
}

fn command_line_data_dir() -> Option<PathBuf> {
    let mut args = std::env::args_os();
    while let Some(arg) = args.next() {
        if arg == "--data-dir" {
            return args.next().map(PathBuf::from);
        }
        if let Some(value) = arg.to_str().and_then(|arg| arg.strip_prefix("--data-dir=")) {
            return Some(PathBuf::from(value));
        }
    }
    None
}

/// The production data root at component-registration time. `nsh_core::data_dir`
/// is engine-context dependent and is not entered yet when native components
/// are registered (NSH registers them while constructing `AppView`, before an
/// engine context exists). This reproduces the runner's documented resolution
/// exactly: an explicit `--data-dir` (how `nsh test` isolates each app), then
/// nsh.json `"dataDir"`, then `<support_dir>/<app id>`. In normal engine
/// contexts `nsh_core::data_dir` still wins if it is already available.
fn default_app_data_dir() -> Result<PathBuf, String> {
    if let Some(dir) = nsh_core::data_dir() {
        return Ok(dir);
    }
    if let Some(dir) = command_line_data_dir() {
        if dir.is_absolute() {
            return Ok(dir);
        }
        return Err("--data-dir is not an absolute path".to_owned());
    }
    if let Some(template) =
        nsh_json().and_then(|manifest| manifest.get("dataDir")?.as_str().map(str::to_owned))
    {
        if let Some(dir) = nsh_engine::resolve_data_dir(&template) {
            return Ok(dir);
        }
    }
    nsh_engine::support_dir()
        .map(|root| root.join(kumiko_app_id()))
        .ok_or_else(|| "the application data directory is unavailable".to_owned())
}

fn extension_store_root(fixture_mode: bool) -> Result<PathBuf, String> {
    if fixture_mode {
        if let Ok(dir) = std::env::var(TEST_STATE_DIR_ENV) {
            let dir = PathBuf::from(dir);
            if !dir.is_absolute() {
                return Err(format!("{TEST_STATE_DIR_ENV} must be an absolute path"));
            }
            return Ok(dir.join("Extensions"));
        }
        return Ok(default_app_data_dir()?
            .join("TestExtensions")
            .join("Extensions"));
    }
    Ok(default_app_data_dir()?.join("Extensions"))
}

fn open_extension_services() -> Result<ExtensionServices, String> {
    let fixture_mode = test_fixture_configured();
    let root = extension_store_root(fixture_mode)?;
    let store = ExtensionStore::open(root.clone())?;
    Ok(ExtensionServices {
        root,
        store,
        load_errors: HashMap::new(),
        last_data_deletion: None,
    })
}

fn services() -> &'static Mutex<Result<ExtensionServices, String>> {
    SERVICES.get_or_init(|| Mutex::new(open_extension_services()))
}

fn lock_services() -> std::sync::MutexGuard<'static, Result<ExtensionServices, String>> {
    services().lock().unwrap_or_else(|error| error.into_inner())
}

fn services_result<R>(f: impl FnOnce(&ExtensionServices) -> R) -> Result<R, String> {
    let guard = lock_services();
    match &*guard {
        Ok(services) => Ok(f(services)),
        Err(error) => Err(error.clone()),
    }
}

fn services_result_mut<R>(
    f: impl FnOnce(&mut ExtensionServices) -> Result<R, String>,
) -> Result<R, String> {
    let mut guard = lock_services();
    match &mut *guard {
        Ok(services) => f(services),
        Err(error) => Err(error.clone()),
    }
}

fn records_with_errors(services: &ExtensionServices) -> Result<Vec<ExtensionRecord>, String> {
    let mut records = services.store.records()?;
    for record in &mut records {
        record.load_error = services.load_errors.get(&record.id).cloned();
    }
    Ok(records)
}

fn list_records() -> Result<Vec<ExtensionRecord>, String> {
    services_result(records_with_errors)?
}

fn set_load_error(id: &str, error: Option<String>) {
    services_result_mut(|services| {
        match error {
            Some(error) => {
                services.load_errors.insert(id.to_owned(), error);
            }
            None => {
                services.load_errors.remove(id);
            }
        }
        Ok(())
    })
    .ok();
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

fn controller_identifier_for_runtime() -> Result<String, String> {
    let root = services_result(|services| services.root.clone())?;
    // Fixture mode uses the same controller.json persistence mechanism as
    // production, seeded with the fixed test UUID so the autoloaded fixture's
    // WebKit data does not multiply across harness runs. Production generates
    // a random identity once and then keeps reading it back.
    let generated = if test_fixture_configured() {
        TEST_CONTROLLER_IDENTIFIER.to_ascii_lowercase()
    } else {
        random_uuid()?
    };
    extension_store::controller_identifier(&root, || generated)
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
        let identifier = controller_identifier_for_runtime()?;
        let uuid = NSUUID::from_string(&NSString::from_str(&identifier))
            .ok_or_else(|| "the extension controller identifier is not a valid UUID".to_owned())?;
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
                controller_identifier: identifier,
                window,
                delegate,
                registry,
                fixture: FixtureState::missing(),
                created: Instant::now(),
                next_generation: 0,
                loaded: HashMap::new(),
                pending: HashMap::new(),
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

fn unsupported_apis_for_context() -> Vec<String> {
    // The comma-separated override exists only so the real-macOS fixture can
    // measure WebKit's documented unsupportedAPIs behavior empirically. It is
    // read only in fixture mode; production always uses the compiled mask.
    if test_fixture_configured() {
        if let Ok(configured) = std::env::var(TEST_UNSUPPORTED_APIS_ENV) {
            return configured
                .split(',')
                .map(str::trim)
                .filter(|entry| !entry.is_empty())
                .map(str::to_owned)
                .collect();
        }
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
unsafe fn apply_unsupported_apis(context: &AnyObject) {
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

fn fixture_env_value(name: &str) -> Option<String> {
    if !test_fixture_configured() {
        return None;
    }
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn unsupported_apis_override_configured() -> bool {
    test_fixture_configured() && std::env::var(TEST_UNSUPPORTED_APIS_ENV).is_ok()
}

// --- Production package lifecycle -------------------------------------------

fn fresh_controller_wait(created: Instant) -> Duration {
    let elapsed = created.elapsed().as_secs_f64();
    if elapsed >= FRESH_CONTROLLER_SECONDS {
        Duration::ZERO
    } else {
        Duration::from_secs_f64(FRESH_CONTROLLER_SECONDS - elapsed)
    }
}

/// The generation discipline of the pending-load map, factored as pure logic
/// so cargo tests can pin it without WebKit: entries carry a monotonic
/// generation, and a stale actor — above all the uncancellable scheduled
/// finish of a superseded load — must never disturb a newer generation's
/// entry.
trait LoadGeneration {
    fn load_generation(&self) -> u64;
}

/// Claims a pending-load entry for finishing: removes and returns it only
/// when it exists AND its generation matches exactly. Every other outcome —
/// missing entry, newer generation in place — errors without touching the
/// map, so a stale finish cannot destroy the load that superseded it.
fn claim_pending_entry<V: LoadGeneration>(
    pending: &mut HashMap<String, V>,
    id: &str,
    generation: u64,
) -> Result<V, String> {
    let Some(current) = pending.get(id) else {
        return Err("the extension load was superseded".to_owned());
    };
    if current.load_generation() != generation {
        return Err("the extension load was superseded".to_owned());
    }
    Ok(pending
        .remove(id)
        .expect("presence checked immediately above"))
}

/// Invalidates a pending entry only while its generation still matches —
/// used to reap zombie entries after a failed load without ever touching a
/// newer legitimate entry for the same id. Returns whether anything was
/// removed.
fn invalidate_pending_entry<V: LoadGeneration>(
    pending: &mut HashMap<String, V>,
    id: &str,
    generation: u64,
) -> bool {
    let current = pending
        .get(id)
        .is_some_and(|entry| entry.load_generation() == generation);
    if !current {
        return false;
    }
    pending.remove(id);
    true
}

impl LoadGeneration for PendingExtensionLoad {
    fn load_generation(&self) -> u64 {
        self.generation
    }
}

fn finish_pending_load(id: &str, generation: u64) -> Result<(), String> {
    EXTENSION_RUNTIME.with(|slot| {
        let mut borrowed = slot.borrow_mut();
        let Some(runtime) = borrowed.as_mut() else {
            return Err("the extension controller is not initialized".to_owned());
        };
        let pending = claim_pending_entry(&mut runtime.pending, id, generation)?;
        let Some(extension) = pending.extension.clone() else {
            runtime.pending.insert(id.to_owned(), pending);
            return Err("the extension package has not finished parsing".to_owned());
        };
        // SAFETY: main-thread public WKWebExtension objects and documented
        // context/controller APIs.
        let result = unsafe {
            prepare_and_load_context(
                &runtime.controller,
                &runtime.window,
                &runtime.registry,
                &pending.record,
                &extension,
            )
        };
        match result {
            Ok(context) => {
                runtime.loaded.insert(
                    id.to_owned(),
                    LoadedExtension {
                        record: pending.record,
                        package_dir: pending.package_dir,
                        extension,
                        context,
                    },
                );
                set_load_error(id, None);
                Ok(())
            }
            Err(error) => {
                set_load_error(id, Some(error.clone()));
                Err(error)
            }
        }
    })
}

fn schedule_pending_finish(id: String, generation: u64, wait: Duration) {
    if wait.is_zero() {
        if let Err(error) = finish_pending_load(&id, generation) {
            log::error!("kumiko/extensions: startup extension load failed: {error}");
        }
        return;
    }
    let when = dispatch2::DispatchTime::try_from(wait).unwrap_or(dispatch2::DispatchTime::NOW);
    let scheduled = DispatchQueue::main().after(when, move || {
        if let Err(error) = finish_pending_load(&id, generation) {
            log::error!("kumiko/extensions: startup extension load failed: {error}");
        }
    });
    if let Err(error) = scheduled {
        log::error!("kumiko/extensions: startup extension load could not be scheduled: {error:?}");
    }
}

fn finish_extension_parse(
    id: String,
    generation: u64,
    extension_ptr: *mut AnyObject,
    error_ptr: *mut AnyObject,
) {
    // SAFETY: WebKit's completion contract passes either a live autoreleased
    // extension object or null, and either a live autoreleased error or null,
    // on the main thread. Retaining the extension makes it safe to store.
    let (extension, error) = unsafe {
        (
            Retained::retain(extension_ptr),
            error_ptr.as_ref().map(object_description),
        )
    };
    let mut finish: Option<(String, u64, Duration)> = None;
    EXTENSION_RUNTIME.with(|slot| {
        let mut borrowed = slot.borrow_mut();
        let Some(runtime) = borrowed.as_mut() else {
            return;
        };
        let current = runtime
            .pending
            .get(&id)
            .is_some_and(|pending| pending.generation == generation);
        if !current {
            return;
        }
        if let Some(error) = error {
            let pending = runtime.pending.remove(&id);
            set_load_error(&id, Some(error.clone()));
            if let Some(reply) = pending.and_then(|pending| pending.reply) {
                let _ = reply.send(Err(error));
            }
            return;
        }
        let Some(extension) = extension else {
            let pending = runtime.pending.remove(&id);
            let error = "WKWebExtension loading returned no extension".to_owned();
            set_load_error(&id, Some(error.clone()));
            if let Some(reply) = pending.and_then(|pending| pending.reply) {
                let _ = reply.send(Err(error));
            }
            return;
        };
        let mut reply = None;
        if let Some(pending) = runtime.pending.get_mut(&id) {
            pending.extension = Some(extension);
            reply = pending.reply.clone();
        }
        if let Some(reply) = reply {
            let _ = reply.send(Ok(()));
        }
        if runtime
            .pending
            .get(&id)
            .is_some_and(|pending| pending.auto_finish)
        {
            finish = Some((
                id.clone(),
                generation,
                fresh_controller_wait(runtime.created),
            ));
        }
    });
    if let Some((id, generation, wait)) = finish {
        schedule_pending_finish(id, generation, wait);
    }
}

/// Starts WebKit's asynchronous package parse on the main thread. Completion
/// is generation-checked before it may become a loaded context, so a disable,
/// update or uninstall supersedes stale work.
fn start_pending_load(
    record: ExtensionRecord,
    package_dir: PathBuf,
    reply: Option<mpsc::Sender<Result<(), String>>>,
    auto_finish: bool,
) -> Result<u64, String> {
    ensure_runtime()?;
    EXTENSION_RUNTIME.with(|slot| {
        let mut borrowed = slot.borrow_mut();
        let runtime = borrowed
            .as_mut()
            .expect("ensure_runtime leaves the runtime initialized");
        runtime.next_generation = runtime.next_generation.wrapping_add(1).max(1);
        let generation = runtime.next_generation;
        runtime.pending.insert(
            record.id.clone(),
            PendingExtensionLoad {
                record: record.clone(),
                package_dir: package_dir.clone(),
                generation,
                extension: None,
                reply,
                auto_finish,
            },
        );
        let url = NSURL::fileURLWithPath(&NSString::from_str(&package_dir.to_string_lossy()));
        let id = record.id.clone();
        let completion = RcBlock::new(move |extension: *mut AnyObject, error: *mut AnyObject| {
            finish_extension_parse(id.clone(), generation, extension, error);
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
        Ok(generation)
    })
}

/// Grants exactly the persisted install-time consent on a fresh context. The
/// granted and denied dictionaries are emptied first, so neither WebKit state
/// nor a stale package can widen what the user accepted; optional permissions
/// and host patterns are never granted.
///
/// # Safety
///
/// All objects must be live public WKWebExtension objects on the main thread.
unsafe fn prepare_and_load_context(
    controller: &AnyObject,
    window: &Retained<KumikoExtensionWindow>,
    registry: &TabRegistry,
    record: &ExtensionRecord,
    extension_object: &AnyObject,
) -> Result<Retained<AnyObject>, String> {
    // SAFETY: documented public WKWebExtensionContext and controller APIs.
    unsafe {
        let context: Retained<AnyObject> = msg_send![
            class(c"WKWebExtensionContext").ok_or_else(|| "WKWebExtensionContext missing".to_owned())?,
            contextForExtension: extension_object
        ];
        let identifier = record.id.to_ascii_lowercase();
        let _: () = msg_send![
            &context,
            setUniqueIdentifier: &*NSString::from_str(&identifier)
        ];
        let origin = format!("webkit-extension://{identifier}/");
        if let Some(base_url) = NSURL::URLWithString(&NSString::from_str(&origin)) {
            let _: () = msg_send![&context, setBaseURL: &*base_url];
        } else {
            return Err("the extension origin could not be constructed".to_owned());
        }
        let _: () = msg_send![&context, setHasAccessToPrivateData: Bool::NO];
        apply_unsupported_apis(&context);

        let empty: Retained<NSDictionary<AnyObject, AnyObject>> = NSDictionary::new();
        let _: () = msg_send![&context, setGrantedPermissions: &*empty];
        let _: () = msg_send![&context, setDeniedPermissions: &*empty];
        let _: () = msg_send![&context, setGrantedPermissionMatchPatterns: &*empty];
        let _: () = msg_send![&context, setDeniedPermissionMatchPatterns: &*empty];

        let requested: Option<Retained<AnyObject>> =
            msg_send![extension_object, requestedPermissions];
        if let Some(requested) = requested {
            for permission in set_objects(&requested) {
                let name = object_description(&permission);
                if record
                    .required_permissions
                    .iter()
                    .any(|allowed| allowed == &name)
                {
                    let _: () = msg_send![
                        &context,
                        setPermissionStatus: GRANTED_EXPLICITLY,
                        forPermission: &*permission
                    ];
                }
            }
        }

        let requested_patterns: Option<Retained<AnyObject>> =
            msg_send![extension_object, allRequestedMatchPatterns];
        if let Some(requested_patterns) = requested_patterns {
            for pattern in set_objects(&requested_patterns) {
                let string: Option<Retained<NSString>> = msg_send![&*pattern, string];
                let name = string.map_or_else(|| object_description(&pattern), |s| s.to_string());
                if record
                    .required_host_patterns
                    .iter()
                    .any(|allowed| allowed == &name)
                {
                    let _: () = msg_send![
                        &context,
                        setPermissionStatus: GRANTED_EXPLICITLY,
                        forMatchPattern: &*pattern
                    ];
                }
            }
        }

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
        sync_context_tab_state(&context, window, registry);
        Ok(context)
    }
}

fn cancel_pending_in_runtime(runtime: &mut ExtensionRuntime, id: &str) {
    runtime.next_generation = runtime.next_generation.wrapping_add(1).max(1);
    runtime.pending.remove(id);
}

/// Cancels pending work and unloads the live context for `id`. A missing
/// context is success: disable/uninstall are state transitions, not dependent
/// on a startup load having succeeded.
fn unload_extension_in_runtime(runtime: &mut ExtensionRuntime, id: &str) -> Result<(), String> {
    cancel_pending_in_runtime(runtime, id);
    let Some(loaded) = runtime.loaded.get(id) else {
        return Ok(());
    };
    let context = loaded.context.clone();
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
    runtime.loaded.remove(id);
    Ok(())
}

fn unload_extension_on_main(id: &str) -> Result<(), String> {
    let id = id.to_owned();
    run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            let mut borrowed = slot.borrow_mut();
            let Some(runtime) = borrowed.as_mut() else {
                return Err("the extension controller is not initialized".to_owned());
            };
            unload_extension_in_runtime(runtime, &id)
        })
    })
}

fn parse_and_load(record: ExtensionRecord, package_dir: PathBuf) -> Result<(), String> {
    let (sender, receiver) = mpsc::channel();
    let parse_record = record.clone();
    let parse_dir = package_dir.clone();
    let generation =
        run_on_main(move || start_pending_load(parse_record, parse_dir, Some(sender), false))?;
    let result = finish_parse_and_load(&record.id, generation, receiver);
    if result.is_err() {
        // every post-start failure must reap the pending entry it armed: a
        // zombie entry would swallow the late parse completion into a load
        // that never finishes. The reap is generation-aware, so a newer
        // legitimate load for the same id is never disturbed.
        invalidate_pending_on_main(&record.id, generation);
    }
    result
}

fn finish_parse_and_load(
    id: &str,
    generation: u64,
    receiver: mpsc::Receiver<Result<(), String>>,
) -> Result<(), String> {
    receiver
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| "the extension package did not finish parsing".to_owned())??;
    let wait = run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            Ok(slot
                .borrow()
                .as_ref()
                .map(|runtime| fresh_controller_wait(runtime.created))
                .unwrap_or(Duration::ZERO))
        })
    })?;
    if !wait.is_zero() {
        std::thread::sleep(wait);
    }
    let finish_id = id.to_owned();
    run_on_main(move || finish_pending_load(&finish_id, generation))?;
    Ok(())
}

/// Reaps a pending entry left behind by a failed parse_and_load, strictly
/// through the generation-aware path: when the entry has already been
/// consumed, removed or legitimately replaced, nothing happens.
fn invalidate_pending_on_main(id: &str, generation: u64) {
    let id = id.to_owned();
    let _ = run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            if let Some(runtime) = slot.borrow_mut().as_mut() {
                invalidate_pending_entry(&mut runtime.pending, &id, generation);
            }
            Ok(())
        })
    });
}

fn load_enabled_at_startup() -> Result<(), String> {
    ensure_runtime()?;
    let records = list_records()?;
    for record in records.into_iter().filter(|record| record.enabled) {
        let package_dir = services_result(|services| services.store.active_path(&record))?;
        if !package_dir.join("manifest.json").is_file() {
            set_load_error(
                &record.id,
                Some("the active extension package is missing".to_owned()),
            );
            continue;
        }
        if let Err(error) = start_pending_load(record.clone(), package_dir, None, true) {
            set_load_error(&record.id, Some(error));
        }
    }
    Ok(())
}

fn remove_package_install_quietly(path: &Path) {
    if let Err(error) = crate::ext_package::remove_tree(path) {
        log::error!(
            "kumiko/extensions: could not remove inactive package tree {}: {error}",
            path.display()
        );
    }
}

fn consume_inspection(token: &str) -> Result<Inspection, String> {
    if !extension_store::valid_token(token) {
        return Err("invalid inspection token".to_owned());
    }
    services_result_mut(|services| services.store.consume_inspection(token))
}

#[derive(Clone, Debug, Default)]
struct ParsedExtensionAccess {
    required_permissions: Vec<String>,
    required_host_patterns: Vec<String>,
    optional_permissions: Vec<String>,
    optional_host_patterns: Vec<String>,
    display_name: Option<String>,
    display_version: Option<String>,
    all_urls_matches_file: bool,
}

/// Reads a match-pattern set as its canonical WebKit pattern strings.
///
/// # Safety
///
/// `set` must be a live NSSet of WKWebExtensionMatchPattern objects on the
/// main thread.
unsafe fn match_pattern_strings(set: &AnyObject) -> Vec<String> {
    // SAFETY: the caller guarantees the object set and thread.
    unsafe {
        let mut strings: Vec<String> = set_objects(set)
            .iter()
            .map(|pattern| {
                let string: Option<Retained<NSString>> = msg_send![&**pattern, string];
                string.map_or_else(|| object_description(pattern), |s| s.to_string())
            })
            .collect();
        strings.sort();
        strings.dedup();
        strings
    }
}

/// Reads a permission set as strings.
///
/// # Safety
///
/// `set` must be a live NSSet of permission strings on the main thread.
unsafe fn permission_strings(set: &AnyObject) -> Vec<String> {
    // SAFETY: the caller guarantees the object set and thread.
    unsafe {
        let mut strings: Vec<String> = set_objects(set)
            .iter()
            .map(|permission| object_description(permission))
            .collect();
        strings.sort();
        strings.dedup();
        strings
    }
}

/// Parses the staged package with WebKit without creating or loading a
/// context. Inspection uses WebKit's own canonical permission/match-pattern
/// sets because those are exactly what a later context can request; parsing
/// alone does not inject, emit events or write extension storage.
fn parse_extension_for_inspection(package_dir: &Path) -> Result<ParsedExtensionAccess, String> {
    if !web_extension_available() {
        return Err("WKWebExtension is unavailable on this macOS version".to_owned());
    }
    let path = package_dir.to_path_buf();
    let (sender, receiver) = mpsc::channel();
    run_on_main(move || {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        let completion = RcBlock::new(
            move |extension_ptr: *mut AnyObject, error_ptr: *mut AnyObject| {
                // SAFETY: WebKit completion objects are live on the main thread
                // for the duration of this callback.
                let result = unsafe {
                    if let Some(error) = error_ptr.as_ref() {
                        Err(object_description(error))
                    } else if let Some(extension) = Retained::retain(extension_ptr) {
                        let requested: Option<Retained<AnyObject>> =
                            msg_send![&extension, requestedPermissions];
                        let optional: Option<Retained<AnyObject>> =
                            msg_send![&extension, optionalPermissions];
                        let required_patterns: Option<Retained<AnyObject>> =
                            msg_send![&extension, allRequestedMatchPatterns];
                        let optional_patterns: Option<Retained<AnyObject>> =
                            msg_send![&extension, optionalPermissionMatchPatterns];
                        let all_urls: Option<Retained<AnyObject>> = msg_send![
                            class(c"WKWebExtensionMatchPattern")
                                .expect("checked by web_extension_available"),
                            allURLsMatchPattern
                        ];
                        let file_url =
                            NSURL::URLWithString(&NSString::from_str("file:///etc/passwd"));
                        let all_urls_matches_file = all_urls.is_some_and(|pattern| {
                            file_url.is_some_and(|url| {
                                let matches: Bool = msg_send![&*pattern, matchesURL: &*url];
                                matches.as_bool()
                            })
                        });
                        Ok(ParsedExtensionAccess {
                            required_permissions: requested
                                .as_deref()
                                .map_or_else(Vec::new, |set| permission_strings(set)),
                            required_host_patterns: required_patterns
                                .as_deref()
                                .map_or_else(Vec::new, |set| match_pattern_strings(set)),
                            optional_permissions: optional
                                .as_deref()
                                .map_or_else(Vec::new, |set| permission_strings(set)),
                            optional_host_patterns: optional_patterns
                                .as_deref()
                                .map_or_else(Vec::new, |set| match_pattern_strings(set)),
                            display_name: {
                                let value: Option<Retained<NSString>> =
                                    msg_send![&extension, displayName];
                                value
                                    .map(|value| value.to_string())
                                    .filter(|value| !value.is_empty())
                            },
                            display_version: {
                                let value: Option<Retained<NSString>> =
                                    msg_send![&extension, displayVersion];
                                value
                                    .map(|value| value.to_string())
                                    .filter(|value| !value.is_empty())
                            },
                            all_urls_matches_file,
                        })
                    } else {
                        Err("WKWebExtension loading returned no extension".to_owned())
                    }
                };
                let _ = sender.send(result);
            },
        );
        // SAFETY: documented public WKWebExtension parse API; no context is
        // created or loaded from the object.
        unsafe {
            let _: () = msg_send![
                class(c"WKWebExtension").expect("checked by web_extension_available"),
                extensionWithResourceBaseURL: &*url,
                completionHandler: &*completion
            ];
        }
        Ok(())
    })?;
    receiver
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| "the extension package did not finish parsing".to_owned())?
}

fn inspect_impl(path: String) -> Result<InspectedExtension, String> {
    let source = PathBuf::from(path);
    let token = random_uuid()?;
    let root = services_result(|services| services.root.clone())?;
    let (mut inspection, _) = extension_store::stage_package(&root, &source, &token)?;
    let parsed = match parse_extension_for_inspection(&inspection.staged_dir) {
        Ok(parsed) => parsed,
        Err(error) => {
            crate::ext_package::remove_tree(&inspection.staged_dir).ok();
            return Err(format!(
                "WebKit could not parse the extension package: {error}"
            ));
        }
    };
    if parsed.all_urls_matches_file
        && (parsed
            .required_host_patterns
            .iter()
            .chain(parsed.optional_host_patterns.iter())
            .any(|pattern| pattern == "<all_urls>")
            || inspection
                .metadata
                .required_host_patterns
                .iter()
                .chain(inspection.metadata.optional_host_patterns.iter())
                .any(|pattern| pattern == "<all_urls>"))
    {
        crate::ext_package::remove_tree(&inspection.staged_dir).ok();
        return Err(
            "<all_urls> includes file-scheme access in this WebKit and is not supported".to_owned(),
        );
    }
    inspection.metadata.name = parsed
        .display_name
        .unwrap_or_else(|| inspection.metadata.name.clone());
    inspection.metadata.version = parsed
        .display_version
        .unwrap_or_else(|| inspection.metadata.version.clone());
    inspection.metadata.required_permissions = parsed.required_permissions;
    inspection.metadata.required_host_patterns = parsed.required_host_patterns;
    inspection.metadata.optional_permissions = parsed.optional_permissions;
    inspection.metadata.optional_host_patterns = parsed.optional_host_patterns;
    let metadata = inspection.metadata.clone();
    services_result_mut(|services| {
        services.store.insert_inspection(inspection);
        Ok(())
    })?;
    Ok(metadata)
}

fn discard_inspection_impl(token: String) -> Result<(), String> {
    services_result_mut(|services| services.store.discard_inspection(&token))
}

fn install_impl(token: String) -> Result<Vec<ExtensionRecord>, String> {
    let _lifecycle = LIFECYCLE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let inspection = consume_inspection(&token)?;
    if list_records()?.len() >= MAX_INSTALLS {
        crate::ext_package::remove_tree(&inspection.staged_dir).ok();
        return Err(format!("kumiko holds at most {MAX_INSTALLS} extensions"));
    }
    let id = random_uuid()?;
    let install_id = id.clone();
    let package_dir = services_result_mut(|services| {
        extension_store::move_inspection_to_slot(&services.store, &inspection, &install_id, 1)
    })
    .map_err(|error| {
        crate::ext_package::remove_tree(&inspection.staged_dir).ok();
        error
    })?;

    let now = extension_store::now_secs();
    let record = ExtensionRecord {
        id: id.clone(),
        name: inspection.metadata.name.clone(),
        version: inspection.metadata.version.clone(),
        enabled: true,
        source_kind: inspection.metadata.source_kind.clone(),
        active_slot: 1,
        required_permissions: inspection.metadata.required_permissions.clone(),
        required_host_patterns: inspection.metadata.required_host_patterns.clone(),
        optional_permissions: inspection.metadata.optional_permissions.clone(),
        optional_host_patterns: inspection.metadata.optional_host_patterns.clone(),
        unsupported_features: inspection.metadata.unsupported_features.clone(),
        consent_timestamp: now,
        installed_at: now,
        updated_at: now,
        tree_hash: inspection.metadata.tree_hash.clone(),
        load_error: None,
    };
    if let Err(error) = parse_and_load(record.clone(), package_dir.clone()) {
        remove_package_install_quietly(&package_dir);
        set_load_error(&id, None);
        return Err(error);
    }
    let save = services_result_mut(|services| services.store.put_record(record.clone()));
    if let Err(error) = save {
        unload_extension_on_main(&id).ok();
        remove_package_install_quietly(&package_dir);
        return Err(error);
    }
    list_records()
}

fn restore_record_after_failed_update(record: &ExtensionRecord) -> Option<String> {
    if !record.enabled {
        return None;
    }
    let package_dir = services_result(|services| services.store.active_path(record)).ok()?;
    match parse_and_load(record.clone(), package_dir) {
        Ok(()) => None,
        Err(error) => Some(error),
    }
}

fn update_impl(id: String, token: String) -> Result<Vec<ExtensionRecord>, String> {
    let _lifecycle = LIFECYCLE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if !extension_store::valid_token(&id) {
        return Err("invalid extension id".to_owned());
    }
    let old_record = services_result_mut(|services| services.store.record(&id))?
        .ok_or_else(|| "the extension is not installed".to_owned())?;
    let inspection = consume_inspection(&token)?;
    let slot = services_result(|services| services.store.next_slot(&id, old_record.active_slot))?;
    let package_dir = services_result_mut(|services| {
        extension_store::move_inspection_to_slot(&services.store, &inspection, &id, slot)
    })
    .map_err(|error| {
        crate::ext_package::remove_tree(&inspection.staged_dir).ok();
        error
    })?;

    let now = extension_store::now_secs();
    let new_record = ExtensionRecord {
        id: id.clone(),
        name: inspection.metadata.name.clone(),
        version: inspection.metadata.version.clone(),
        enabled: old_record.enabled,
        source_kind: inspection.metadata.source_kind.clone(),
        active_slot: slot,
        required_permissions: inspection.metadata.required_permissions.clone(),
        required_host_patterns: inspection.metadata.required_host_patterns.clone(),
        optional_permissions: inspection.metadata.optional_permissions.clone(),
        optional_host_patterns: inspection.metadata.optional_host_patterns.clone(),
        unsupported_features: inspection.metadata.unsupported_features.clone(),
        consent_timestamp: now,
        installed_at: old_record.installed_at,
        updated_at: now,
        tree_hash: inspection.metadata.tree_hash.clone(),
        load_error: None,
    };

    let cleanup_failed_update = || {
        remove_package_install_quietly(&package_dir);
    };
    if old_record.enabled {
        if let Err(error) = unload_extension_on_main(&id) {
            cleanup_failed_update();
            return Err(error);
        }
        if let Err(error) = parse_and_load(new_record.clone(), package_dir.clone()) {
            let restore_error = restore_record_after_failed_update(&old_record);
            cleanup_failed_update();
            return Err(match restore_error {
                Some(restore) => {
                    format!("{error}; restoring the previous version also failed: {restore}")
                }
                None => error,
            });
        }
    }

    if let Err(error) = services_result_mut(|services| services.store.put_record(new_record)) {
        if old_record.enabled {
            unload_extension_on_main(&id).ok();
            let _ = restore_record_after_failed_update(&old_record);
        }
        cleanup_failed_update();
        return Err(error);
    }
    let old_slot =
        services_result(|services| services.store.slot_path(&id, old_record.active_slot));
    if let Ok(old_slot) = old_slot {
        if old_slot != package_dir {
            remove_package_install_quietly(&old_slot);
        }
    }
    list_records()
}

/// Whether the runtime currently holds a loaded context or a pending load
/// for `id`. The pending half matters: a startup load still in flight must
/// not be duplicated by a well-meaning enable toggle. Any runtime failure
/// reads as "nothing loaded", which sends the caller down the honest load
/// path where the real error surfaces.
fn extension_load_active(id: &str) -> bool {
    let id = id.to_owned();
    run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            Ok(slot.borrow().as_ref().is_some_and(|runtime| {
                runtime.loaded.contains_key(&id) || runtime.pending.contains_key(&id)
            }))
        })
    })
    .unwrap_or(false)
}

fn set_enabled_impl(id: String, enabled: bool) -> Result<Vec<ExtensionRecord>, String> {
    let _lifecycle = LIFECYCLE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let mut record = services_result_mut(|services| services.store.record(&id))?
        .ok_or_else(|| "the extension is not installed".to_owned())?;
    if record.enabled == enabled && (!enabled || extension_load_active(&id)) {
        return list_records();
    }
    // An already-"enabled" record with no live context and no pending load is
    // inconsistent state — a startup load failure or crash-inconsistent
    // persistence — and the naive early return above would make recovery
    // impossible: the toggle would no-op forever. Falling through performs
    // the load and repairs the state.
    if enabled {
        let package_dir = services_result(|services| services.store.active_path(&record))?;
        if let Err(error) = parse_and_load(record.clone(), package_dir) {
            return Err(error);
        }
        record.enabled = true;
        if let Err(error) =
            services_result_mut(|services| services.store.put_record(record.clone()))
        {
            unload_extension_on_main(&id).ok();
            return Err(error);
        }
    } else {
        unload_extension_on_main(&id)?;
        record.enabled = false;
        services_result_mut(|services| services.store.put_record(record.clone()))?;
        set_load_error(&id, None);
    }
    list_records()
}

/// Deletes every WebKit data record whose documented unique identifier is the
/// install record id, using every data type WebKit exposes. The nested
/// completions stay on the main thread; only the small evidence result crosses
/// back to the lifecycle thread.
fn remove_extension_data(id: &str) -> Result<String, String> {
    let id_owned = id.to_owned();
    let (sender, receiver) = mpsc::channel();
    run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            let borrowed = slot.borrow();
            let Some(runtime) = borrowed.as_ref() else {
                let _ = sender.send(Err("the extension controller is not initialized".to_owned()));
                return Ok(());
            };
            // SAFETY: documented WKWebExtensionController class and instance
            // data-deletion APIs on the main thread.
            unsafe {
                let types: Option<Retained<AnyObject>> = msg_send![
                    class(c"WKWebExtensionController").expect("checked during runtime setup"),
                    allExtensionDataTypes
                ];
                let Some(types) = types else {
                    let _ = sender.send(Err("WebKit exposed no extension data types".to_owned()));
                    return Ok(());
                };
                let controller = runtime.controller.clone();
                let wanted = id_owned.clone();
                let removal_types = types.clone();
                let fetched = RcBlock::new(move |records_ptr: *mut AnyObject| {
                    // SAFETY: WebKit's completion contract passes a live
                    // autoreleased NSArray (or null) on the main thread;
                    // retaining keeps it alive for the duration of the block.
                    let Some(records) = Retained::retain(records_ptr) else {
                        let _ = sender.send(Ok("no WebKit extension data record".to_owned()));
                        return;
                    };
                    // SAFETY: records is a live NSArray of data records on the
                    // main thread, and every property read below is a
                    // documented WKWebExtensionDataRecord property.
                    let (matching, bytes, mut type_names) = {
                        let objects = array_objects(&records);
                        let mut matching = Vec::new();
                        let mut bytes = 0usize;
                        let mut type_names = Vec::new();
                        for record in objects {
                            let unique: Option<Retained<NSString>> = msg_send![&*record, uniqueIdentifier];
                            if unique.is_none_or(|unique| unique.to_string() != wanted) {
                                continue;
                            }
                            let size: usize = msg_send![&*record, totalSizeInBytes];
                            bytes = bytes.saturating_add(size);
                            let contained: Option<Retained<AnyObject>> = msg_send![&*record, containedDataTypes];
                            if let Some(contained) = contained {
                                for data_type in set_objects(&contained) {
                                    type_names.push(object_description(&data_type));
                                }
                            }
                            matching.push(record);
                        }
                        (matching, bytes, type_names)
                    };
                    if matching.is_empty() {
                        let _ = sender.send(Ok("no WebKit extension data record".to_owned()));
                        return;
                    }
                    type_names.sort();
                    type_names.dedup();
                    let count = matching.len();
                    let array = NSArray::from_retained_slice(&matching);
                    let done_sender = sender.clone();
                    let keep_alive = (controller.clone(), removal_types.clone());
                    let done = RcBlock::new(move || {
                        let _ = &keep_alive;
                        let _ = done_sender.send(Ok(format!(
                            "removed {count} WebKit extension data record(s), {bytes} bytes, types: {}",
                            type_names.join(",")
                        )));
                    });
                    let _: () = msg_send![
                        &controller,
                        removeDataOfTypes: &*removal_types,
                        fromDataRecords: &*array,
                        completionHandler: &*done
                    ];
                });
                let _: () = msg_send![
                    &runtime.controller,
                    fetchDataRecordsOfTypes: &*types,
                    completionHandler: &*fetched
                ];
            }
            Ok(())
        })
    })?;
    receiver
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| "WebKit extension data deletion did not finish".to_owned())?
}

fn uninstall_impl(id: String) -> Result<Vec<ExtensionRecord>, String> {
    let _lifecycle = LIFECYCLE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let record = services_result_mut(|services| services.store.record(&id))?
        .ok_or_else(|| "the extension is not installed".to_owned())?;
    unload_extension_on_main(&id)?;
    if let Err(error) = uninstall_after_unload(&id, &record) {
        // The context is already gone but the record survives, so a bare
        // error return would strand the extension enabled-yet-unloaded, with
        // no way back: re-enabling would early-return on the stored flag.
        // Restore the pre-uninstall runtime state from the still-present
        // active slot — mirroring update_impl's restore-on-failure — so the
        // user can retry; a disabled record needs no restore because its
        // pre-uninstall runtime state is exactly "not loaded".
        let restore_error = restore_record_after_failed_update(&record);
        return Err(match restore_error {
            Some(restore) => {
                format!("{error}; restoring the extension also failed: {restore}")
            }
            None => error,
        });
    }
    list_records()
}

/// The destructive tail of uninstall after the context is unloaded, in
/// priority order: WebKit extension data first (it is keyed by the extension
/// identity and becomes unreachable once the record is gone), then the
/// package copy, then the record itself.
fn uninstall_after_unload(id: &str, record: &ExtensionRecord) -> Result<(), String> {
    let evidence = remove_extension_data(id)?;
    services_result_mut(|services| {
        services.last_data_deletion = Some(evidence.clone());
        Ok(())
    })
    .ok();
    let package_root = services_result(|services| services.store.package_root(&record.id))?;
    crate::ext_package::remove_tree(&package_root).map_err(|error| error.to_string())?;
    services_result_mut(|services| {
        services.store.remove_record(id)?;
        services.load_errors.remove(id);
        Ok(())
    })?;
    Ok(())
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
        apply_unsupported_apis(&context);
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

/// Initializes extension persistence, the production controller and startup
/// loads before the webview prewarm chain creates its first configuration.
/// The fixture environment keeps its M1 isolated controller/store exactly;
/// without it this is real product surface rather than a test hook.
pub(crate) fn initialize_from_environment() {
    // Force service initialization here, not at first use: the persistent
    // controller identifier must exist before any webview configuration is
    // created because WKWebViewConfiguration.webExtensionController is fixed
    // at webview initialization.
    let service_error = match &*lock_services() {
        Ok(_) => None,
        Err(error) => Some(error.clone()),
    };
    if let Some(error) = service_error {
        log::error!("kumiko/extensions: store initialization failed: {error}");
        return;
    }
    services_result_mut(|services| {
        services.store.sweep_orphans();
        Ok(())
    })
    .ok();
    // Installed extensions use the same startup path in fixture mode as in
    // production: a fresh process must reload persisted enabled records
    // without any lifecycle call. The fixture autoload below is additional
    // test surface, not a replacement for that path.
    if let Err(error) = run_on_main(load_enabled_at_startup) {
        log::error!("kumiko/extensions: startup extension loading failed: {error}");
    }
    if test_fixture_configured() {
        let Ok(path) = std::env::var(TEST_FIXTURE_ENV) else {
            return;
        };
        if let Err(error) = run_on_main(move || start_fixture_load(path)) {
            log::error!("kumiko/extensions: fixture initialization failed: {error}");
        }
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
            "tab",
            "loadURL:forWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(loadURL:forWebExtensionContext:completionHandler:),
        ),
        signature_line(
            "tab",
            "reloadFromOrigin:forWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(reloadFromOrigin:forWebExtensionContext:completionHandler:),
        ),
        signature_line(
            "tab",
            "goBackForWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(goBackForWebExtensionContext:completionHandler:),
        ),
        signature_line(
            "tab",
            "goForwardForWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(goForwardForWebExtensionContext:completionHandler:),
        ),
        signature_line(
            "tab",
            "setZoomFactor:forWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(setZoomFactor:forWebExtensionContext:completionHandler:),
        ),
        signature_line(
            "tab",
            "takeSnapshotUsingConfiguration:forWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(takeSnapshotUsingConfiguration:forWebExtensionContext:completionHandler:),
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
            let web = tab.ivars().web.load();
            // Browser-truth mutation evidence: the URL and zoom factor are
            // read straight off the real WKWebView through documented getters
            // so fixture assertions do not have to trust the extension-facing
            // tabs.query mirror of the same state.
            let url: Option<Retained<NSURL>> = web.as_ref().and_then(|web| {
                // SAFETY: WKWebView's documented URL getter.
                unsafe { msg_send![&**web, URL] }
            });
            let zoom: Option<f64> = web.as_ref().map(|web| {
                // SAFETY: WKWebView's documented pageZoom getter.
                unsafe { msg_send![&**web, pageZoom] }
            });
            json!({
                "index": index,
                "orderKey": order_key.is_finite().then_some(order_key),
                "registrationSequence": tab.ivars().registration_sequence.get(),
                "browserActive": tab.ivars().browser_active.get(),
                "active": active
                    .as_ref()
                    .is_some_and(|active| std::ptr::eq(&**active, &**tab)),
                "webAlive": web.is_some(),
                "url": url.map(|url| url.absoluteString().map_or_else(String::new, |text| text.to_string())),
                "pageZoom": zoom,
            })
        })
        .collect()
}

fn store_diagnostics() -> serde_json::Value {
    services_result(|services| {
        let mut installs: Vec<serde_json::Value> = Vec::new();
        if let Ok(entries) = std::fs::read_dir(services.root.join("packages")) {
            for entry in entries.flatten() {
                let mut slots: Vec<String> = std::fs::read_dir(entry.path())
                    .map(|slots| {
                        slots
                            .flatten()
                            .map(|slot| slot.file_name().to_string_lossy().into_owned())
                            .collect()
                    })
                    .unwrap_or_default();
                slots.sort();
                installs.push(json!({
                    "id": entry.file_name().to_string_lossy(),
                    "slots": slots,
                }));
            }
        }
        installs.sort_by(|left, right| left["id"].as_str().cmp(&right["id"].as_str()));
        let staging_entries = std::fs::read_dir(services.root.join("staging"))
            .map(|entries| entries.flatten().count())
            .unwrap_or(0);
        json!({
            "root": services.root.to_string_lossy(),
            "installs": installs,
            "stagingEntries": staging_entries,
            "lastDataDeletion": services.last_data_deletion,
        })
    })
    .unwrap_or_else(|error| json!({ "error": error }))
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
                "restartPhase": fixture_env_value(RESTART_PHASE_ENV),
                "restartExpectedSentinel": fixture_env_value(RESTART_SENTINEL_ENV),
                "unsupportedAPIs": unsupported_apis_for_context(),
                "unsupportedAPIsOverride": unsupported_apis_override_configured(),
                "store": store_diagnostics(),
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
            "controllerIdentifier": runtime.controller_identifier.as_str(),
            "controllerAgeSeconds": runtime.created.elapsed().as_secs_f64(),
            "restartPhase": fixture_env_value(RESTART_PHASE_ENV),
            "restartExpectedSentinel": fixture_env_value(RESTART_SENTINEL_ENV),
            "unsupportedAPIs": unsupported_apis_for_context(),
            "unsupportedAPIsOverride": unsupported_apis_override_configured(),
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
            "loadedIds": runtime.loaded.keys().collect::<Vec<_>>(),
            "pendingIds": runtime.pending.keys().collect::<Vec<_>>(),
            "store": store_diagnostics(),
        })
        .to_string()
    })
}

/// Local extension package management and lifecycle operations.
#[module]
pub struct Extensions;

#[module]
impl Extensions {
    /// Lets the user choose one unpacked extension folder or zip archive.
    /// The picker is NSH's official Rust-only file-dialog service; validation
    /// happens after selection because one macOS dialog may legitimately
    /// return either a folder or a zip.
    pub async fn pick_package() -> Result<Option<String>, String> {
        let dialog = nsh_core::file_dialog::OpenDialog::files_and_folders()
            .title("Choose Extension")
            .button_label("Choose");
        let picked = pick_paths(dialog).await?;
        let Some(path) = picked.and_then(|mut paths| {
            if paths.is_empty() {
                None
            } else {
                Some(paths.remove(0))
            }
        }) else {
            return Ok(None);
        };
        path.to_str()
            .map(str::to_owned)
            .ok_or_else(|| "the selected path is not valid UTF-8".to_owned())
            .map(Some)
    }

    /// Validates and privately stages a chosen package, returning the exact
    /// metadata any consent UI may show. Nothing is installed or loaded here.
    pub async fn inspect(path: String) -> Result<InspectedExtension, String> {
        blocking(move || inspect_impl(path))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Discards a private staged inspection after cancelled consent.
    pub async fn discard_inspection(token: String) -> Result<(), String> {
        blocking(move || discard_inspection_impl(token))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Installs an already inspected package after explicit user consent.
    pub async fn install(token: String) -> Result<Vec<ExtensionRecord>, String> {
        blocking(move || install_impl(token))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Replaces an installed package with an already inspected update after explicit user consent.
    pub async fn update(id: String, token: String) -> Result<Vec<ExtensionRecord>, String> {
        blocking(move || update_impl(id, token))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Lists installed extensions and honest load errors.
    pub async fn list() -> Result<Vec<ExtensionRecord>, String> {
        blocking(list_records)
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Enables or disables an extension. Disabled extensions are unloaded and produce no new injection or events.
    pub async fn set_enabled(id: String, enabled: bool) -> Result<Vec<ExtensionRecord>, String> {
        blocking(move || set_enabled_impl(id, enabled))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Unloads an extension, deletes its WebKit data records, then removes its package and metadata.
    pub async fn uninstall(id: String) -> Result<Vec<ExtensionRecord>, String> {
        blocking(move || uninstall_impl(id))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// A JSON snapshot of controller, fixture, adapter protocol and signature state.
    pub async fn test_status() -> Result<String, String> {
        if !test_fixture_configured() {
            return Ok(
                json!({"testOnly": true, "available": web_extension_available()}).to_string(),
            );
        }
        run_on_main(|| Ok(status_json()))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        LoadGeneration, claim_pending_entry, invalidate_pending_entry, validate_fixture_path,
    };
    use std::collections::HashMap;

    #[test]
    fn fixture_path_rejects_empty_relative_and_missing_paths() {
        assert!(validate_fixture_path("").is_err());
        assert!(validate_fixture_path("relative/fixture").is_err());
        assert!(validate_fixture_path("/definitely/missing/kumiko-extension-fixture").is_err());
    }

    #[derive(Debug)]
    struct StubPending {
        generation: u64,
        payload: u32,
    }

    impl LoadGeneration for StubPending {
        fn load_generation(&self) -> u64 {
            self.generation
        }
    }

    fn pending_with(generation: u64) -> HashMap<String, StubPending> {
        let mut map = HashMap::new();
        map.insert(
            "x".to_owned(),
            StubPending {
                generation,
                payload: generation as u32,
            },
        );
        map
    }

    // The defect-1 regression: a stale finish — the uncancellable scheduled
    // completion of a superseded load — must error without touching the newer
    // generation's entry. Before the fix the entry was removed first and the
    // newer load's reply was never sent.
    #[test]
    fn a_stale_claim_never_removes_a_newer_generation() {
        let mut map = pending_with(2);
        let result = claim_pending_entry(&mut map, "x", 1);
        assert_eq!(result.unwrap_err(), "the extension load was superseded");
        assert_eq!(map.len(), 1, "the newer entry must survive the stale claim");
        assert_eq!(map["x"].generation, 2);
    }

    #[test]
    fn a_matching_claim_removes_and_hands_over_the_entry() {
        let mut map = pending_with(2);
        let claimed = claim_pending_entry(&mut map, "x", 2).expect("the generation matches");
        assert_eq!(claimed.payload, 2);
        assert!(map.is_empty(), "a claimed entry is consumed");
    }

    #[test]
    fn a_claim_for_a_missing_entry_errors_without_side_effects() {
        let mut map: HashMap<String, StubPending> = HashMap::new();
        let result = claim_pending_entry(&mut map, "x", 1);
        assert_eq!(result.unwrap_err(), "the extension load was superseded");
        assert!(map.is_empty());
        // and a claim against a different id leaves other entries alone
        let mut map = pending_with(2);
        assert!(claim_pending_entry(&mut map, "other", 2).is_err());
        assert_eq!(map.len(), 1);
    }

    // The defect-2 regression: the zombie reap must remove exactly the failed
    // load's own generation and nothing else.
    #[test]
    fn invalidation_removes_only_the_matching_generation() {
        let mut map = pending_with(3);
        assert!(invalidate_pending_entry(&mut map, "x", 3));
        assert!(map.is_empty());

        let mut map = pending_with(4);
        assert!(
            !invalidate_pending_entry(&mut map, "x", 3),
            "a newer legitimate entry must survive the reap of the failed load"
        );
        assert_eq!(map.len(), 1);
        assert_eq!(map["x"].generation, 4);
    }

    #[test]
    fn invalidation_of_a_missing_entry_is_a_noop() {
        let mut map: HashMap<String, StubPending> = HashMap::new();
        assert!(!invalidate_pending_entry(&mut map, "x", 9));
        assert!(map.is_empty());
    }
}
