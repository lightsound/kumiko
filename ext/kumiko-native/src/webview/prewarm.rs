//! Process-wide WebKit warming for `kumiko/webview`: a shared process pool
//! plus one spare web view made before the first component needs it. The spare
//! has no page, delegate, script handler or user script; those are attached
//! when a component adopts it, then another spare is queued.

use std::cell::{Cell, RefCell};

use dispatch2::DispatchQueue;
use objc2::{
    MainThreadMarker, msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSRect, NSString};

use super::{class, content_blocking, set_draws_background_transparent, webkit};
use crate::extensions;

thread_local! {
    /// The process pool warm-up reached. Holding it keeps WebKit's shared
    /// process-pool state alive for configurations made later.
    static WEB_POOL: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
    /// One unused web view and the configuration it was made with.
    static WEB_SPARE: RefCell<Option<(Retained<AnyObject>, Retained<AnyObject>)>> = const { RefCell::new(None) };
    /// A warm chain is on the main queue; at most one runs.
    static WEB_SPARE_SCHEDULED: Cell<bool> = const { Cell::new(false) };
}

/// Queues warm-up on the main queue. Registration normally already runs on
/// the main thread; when it does not, only the scheduling hop happens here and
/// every WebKit object is still made with a main-thread guarantee.
pub(crate) fn prewarm_later() {
    if MainThreadMarker::new().is_none() {
        DispatchQueue::main().exec_async(prewarm_later);
        return;
    }
    // WebKit's store implementation asserts main-runloop use and answers
    // completion blocks there; prepare only after the main-thread hop above.
    content_blocking::prepare();
    if WEB_SPARE_SCHEDULED.replace(true) {
        return;
    }
    DispatchQueue::main().exec_async(|| warm_step(0));
}

/// Takes the spare for a component, if warm-up finished one, and queues its
/// replacement. The tuple is `(configuration, webview)`.
pub(crate) fn take_spare() -> Option<(Retained<AnyObject>, Retained<AnyObject>)> {
    if MainThreadMarker::new().is_none() {
        return None;
    }
    let spare = WEB_SPARE.with(|spare| spare.borrow_mut().take());
    if spare.is_some() {
        prewarm_later();
    }
    spare
}

/// Gives `config` the warmed process pool when one exists.
///
/// # Safety
///
/// `config` must be a live `WKWebViewConfiguration` on the main thread.
pub(crate) unsafe fn share_process_pool(config: &AnyObject) {
    if let Some(pool) = WEB_POOL.with(|pool| pool.borrow().clone()) {
        // SAFETY: the caller's configuration and WKWebViewConfiguration's
        // documented processPool setter.
        unsafe {
            let _: () = msg_send![config, setProcessPool: &*pool];
        }
    }
}

fn warm_step(step: u8) {
    if MainThreadMarker::new().is_none() || WEB_SPARE.with(|spare| spare.borrow().is_some()) {
        WEB_SPARE_SCHEDULED.set(false);
        return;
    }
    if !webkit() {
        WEB_SPARE_SCHEDULED.set(false);
        return;
    }
    // SAFETY: WebKit's documented API, sent dynamically after WebKit is
    // loaded. Each step is one main-queue turn so warm-up does not become a
    // single long startup stall.
    let more = unsafe {
        match step {
            0 => class(c"WKWebView").is_some_and(|cls| {
                let _: Bool = msg_send![cls, handlesURLScheme: &*NSString::from_str("https")];
                true
            }),
            1 => class(c"WKWebsiteDataStore").is_some_and(|cls| {
                let store: Option<Retained<AnyObject>> = msg_send![cls, defaultDataStore];
                store.is_some()
            }),
            2 => {
                let Some(config) = make_configuration() else {
                    WEB_SPARE_SCHEDULED.set(false);
                    return;
                };
                let pool: Option<Retained<AnyObject>> = msg_send![&config, processPool];
                let warmed = pool.is_some();
                WEB_POOL.with(|slot| *slot.borrow_mut() = pool);
                warmed
            }
            3 => make_configuration().is_some(),
            _ => {
                make_spare_web();
                false
            }
        }
    };
    if more {
        DispatchQueue::main().exec_async(move || warm_step(step + 1));
    } else {
        WEB_SPARE_SCHEDULED.set(false);
    }
}

fn make_configuration() -> Option<Retained<AnyObject>> {
    // SAFETY: WebKit's documented configuration objects. Touching these
    // properties here moves their one-time initialization out of the first
    // component's creation.
    unsafe {
        let config: Retained<AnyObject> = msg_send![class(c"WKWebViewConfiguration")?, new];
        share_process_pool(&config);
        extensions::attach_to_configuration(&config);
        let preferences: Retained<AnyObject> = msg_send![&config, preferences];
        let _: () = msg_send![&preferences, setElementFullscreenEnabled: true];
        let _: Option<Retained<AnyObject>> = msg_send![&config, websiteDataStore];
        let _: Option<Retained<AnyObject>> = msg_send![&config, processPool];
        let _: Option<Retained<AnyObject>> = msg_send![&config, userContentController];
        let _: Option<Retained<AnyObject>> = msg_send![&config, defaultWebpagePreferences];
        Some(config)
    }
}

fn make_spare_web() {
    if WEB_SPARE.with(|spare| spare.borrow().is_some()) {
        return;
    }
    // SAFETY: WebKit's documented WKWebView initializer. Nothing is loaded;
    // the point is to pay framework/configuration/view creation before the
    // first real component asks for one.
    let spare = unsafe {
        (|| {
            let config = make_configuration()?;
            let alloc: Allocated<AnyObject> = msg_send![class(c"WKWebView")?, alloc];
            let web: Retained<AnyObject> = msg_send![
                alloc,
                initWithFrame: NSRect::ZERO,
                configuration: &*config
            ];
            // Same deliberate drawsBackground KVC exception as component
            // creation, shared so warmed and unwarmed webviews behave alike
            // and so both use the private-implementation availability guard.
            set_draws_background_transparent(&web);
            Some((config, web))
        })()
    };
    WEB_SPARE.with(|slot| *slot.borrow_mut() = spare);
}
