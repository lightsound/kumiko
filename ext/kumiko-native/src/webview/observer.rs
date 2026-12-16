//! Old-style KVO observer of one web view's documented `URL`, `title` and
//! `estimatedProgress` properties, plus the registration helper.

use std::ffi::c_void;

use objc2::{
    ClassType, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyClass, AnyObject},
};
use objc2_foundation::{NSKeyValueObservingOptions, NSObject, NSObjectProtocol, NSString};

use super::handler::KumikoWebHandler;
use super::navigation_state::web_loading;

/// The context of kumiko's own KVO registrations. Using this observer class's
/// address keeps it distinct from observations a superclass or WebKit makes.
fn kumiko_kvo_context() -> *mut c_void {
    KumikoWebObserver::class() as *const AnyClass as *mut c_void
}

pub(super) struct KumikoWebObserverIvars {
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
    pub(super) struct KumikoWebObserver;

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
    pub(super) fn new(
        mtm: MainThreadMarker,
        handler: &Retained<KumikoWebHandler>,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(KumikoWebObserverIvars {
            handler: Weak::from(handler),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

/// Registers or removes old-style KVO for the WKWebView properties WebKit
/// documents as KVO-compliant and relevant here: `URL`, `title` and
/// `estimatedProgress`.
pub(super) fn set_web_observation(web: &AnyObject, observer: &KumikoWebObserver, add: bool) {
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
