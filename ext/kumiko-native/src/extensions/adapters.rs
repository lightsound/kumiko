use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSArray, NSObject, NSObjectProtocol, NSString, NSURL};

use super::{
    mutation_denial::{deny_browser_mutation, deny_snapshot_capture},
    webkit_types::WebExtensionController,
};

pub(crate) const TAB_CHANGED_LOADING: usize = 1 << 1;
pub(crate) const TAB_CHANGED_TITLE: usize = 1 << 7;
pub(crate) const TAB_CHANGED_URL: usize = 1 << 8;

pub(super) struct TabRegistry {
    pub(super) tabs: RefCell<Vec<Weak<KumikoExtensionTab>>>,
    pub(super) active: RefCell<Weak<KumikoExtensionTab>>,
    pub(super) next_sequence: Cell<u64>,
}

impl TabRegistry {
    pub(super) fn new() -> Self {
        Self {
            tabs: RefCell::new(Vec::new()),
            active: RefCell::new(Weak::default()),
            next_sequence: Cell::new(0),
        }
    }

    pub(super) fn live_tabs(&self) -> Vec<Retained<KumikoExtensionTab>> {
        let mut tabs = self.tabs.borrow_mut();
        tabs.retain(|tab| tab.load().is_some());
        tabs.iter().filter_map(Weak::load).collect()
    }

    /// Live tabs in browser-model order. `order_key` is the browser shell's
    /// ordering input (kumiko's vertical-list order); registration order is
    /// only the deterministic fallback for components that did not supply one.
    pub(super) fn ordered_tabs(&self) -> Vec<Retained<KumikoExtensionTab>> {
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

    pub(super) fn active_tab(&self) -> Option<Retained<KumikoExtensionTab>> {
        self.active.borrow().load()
    }

    pub(super) fn is_active(&self, tab: &KumikoExtensionTab) -> bool {
        self.active
            .borrow()
            .load()
            .is_some_and(|active| std::ptr::eq(&*active, tab))
    }

    /// Clears `tab` as the active adapter, returning whether it was active.
    pub(super) fn clear_active(&self, tab: &Retained<KumikoExtensionTab>) -> bool {
        let is_active = self.is_active(tab);
        if is_active {
            *self.active.borrow_mut() = Weak::default();
        }
        is_active
    }

    pub(super) fn position(&self, needle: &KumikoExtensionTab) -> usize {
        self.ordered_tabs()
            .iter()
            .position(|tab| std::ptr::eq(&**tab, needle))
            .unwrap_or(usize::MAX)
    }

    pub(super) fn register(&self, tab: &Retained<KumikoExtensionTab>) {
        let sequence = self.next_sequence.get() + 1;
        self.next_sequence.set(sequence);
        tab.ivars().registration_sequence.set(sequence);
        self.tabs.borrow_mut().push(Weak::from(tab));
    }

    pub(super) fn unregister(&self, tab: &Retained<KumikoExtensionTab>) {
        self.clear_active(tab);
        self.tabs.borrow_mut().retain(|candidate| {
            candidate
                .load()
                .is_none_or(|live| !std::ptr::eq(&*live, &**tab))
        });
    }
}

pub struct KumikoExtensionWindowIvars {
    pub(super) registry: Rc<TabRegistry>,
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
    pub(super) fn new(mtm: MainThreadMarker, registry: Rc<TabRegistry>) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(KumikoExtensionWindowIvars { registry });
        // SAFETY: NSObject's designated initializer on a newly allocated object.
        unsafe { msg_send![super(this), init] }
    }
}

pub struct KumikoExtensionTabIvars {
    pub(super) web: Weak<AnyObject>,
    pub(super) window: Retained<KumikoExtensionWindow>,
    pub(super) registry: Rc<TabRegistry>,
    pub(super) controller: Retained<WebExtensionController>,
    pub(super) order_key: Cell<f64>,
    pub(super) browser_active: Cell<bool>,
    pub(super) registration_sequence: Cell<u64>,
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
    pub(super) fn new(
        mtm: MainThreadMarker,
        web: &AnyObject,
        window: &Retained<KumikoExtensionWindow>,
        registry: Rc<TabRegistry>,
        controller: &Retained<WebExtensionController>,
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
    pub(super) window: Weak<KumikoExtensionWindow>,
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
    pub(super) fn new(
        mtm: MainThreadMarker,
        window: &Retained<KumikoExtensionWindow>,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(KumikoExtensionControllerDelegateIvars {
            window: Weak::from(window),
        });
        // SAFETY: NSObject's designated initializer on a newly allocated object.
        unsafe { msg_send![super(this), init] }
    }
}
