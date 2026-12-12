//! Process-wide preparation of kumiko's bundled WebKit content-rule list.
//! WebKit compiles the JSON once per ruleset hash and keeps it in its store;
//! every web view then attaches the same immutable compiled object.

use std::{cell::RefCell, sync::OnceLock};

use dispatch2::DispatchQueue;
use objc2::{MainThreadMarker, msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::NSString;

use super::{class, webkit};

const RULES_JSON: &str = include_str!("../../content-blocking-rules.json");
const RULESET_ID_PREFIX: &str = "com.example.kumiko.content-blocking.v1";

type ReadyJob = Box<dyn FnOnce()>;

// A compiled rule list is an immutable token: it exposes no mutable API and is
// only retained here long enough to hand back to main-thread WebKit callers.
struct SendableList(Retained<AnyObject>);
// SAFETY: the object is immutable, exposes no mutable operation to call, and
// is only moved back to the main thread; retain/release itself is thread-safe.
unsafe impl Send for SendableList {}

enum Prepared {
    Idle,
    Waiting(Vec<ReadyJob>),
    Ready(Option<Retained<AnyObject>>),
}

thread_local! {
    static PREPARED: RefCell<Prepared> = const { RefCell::new(Prepared::Idle) };
}

/// Starts lookup/compilation as early as possible. All WebKit objects remain
/// on the main queue even when registration itself happened elsewhere.
pub(crate) fn prepare() {
    if MainThreadMarker::new().is_none() {
        DispatchQueue::main().exec_async(prepare);
        return;
    }
    with_ready(|| {});
}

/// Whether lookup/compilation has finished, successfully or not. Web view
/// creation waits for this state so the first navigation has a deterministic
/// protection decision instead of racing the store.
pub(crate) fn resolved() -> bool {
    PREPARED.with(|prepared| matches!(&*prepared.borrow(), Prepared::Ready(_)))
}

/// The compiled list, or `None` when WebKit has no store or rejected the
/// rules. `None` is deliberately degraded browsing, not a component failure.
pub(crate) fn list() -> Option<Retained<AnyObject>> {
    PREPARED.with(|prepared| match &*prepared.borrow() {
        Prepared::Ready(list) => list.clone(),
        _ => None,
    })
}

/// Calls `job` once the store answer is known. Completion handlers are held
/// in one waiting set, so concurrent first web views share exactly one lookup.
pub(crate) fn with_ready(job: impl FnOnce() + 'static) {
    let mut job = Some(job);
    let (ready, start) = PREPARED.with(|prepared| {
        let mut prepared = prepared.borrow_mut();
        match &mut *prepared {
            Prepared::Ready(_) => (true, false),
            Prepared::Waiting(jobs) => {
                jobs.push(Box::new(job.take().expect("job once")) as ReadyJob);
                (false, false)
            }
            Prepared::Idle => {
                *prepared =
                    Prepared::Waiting(vec![Box::new(job.take().expect("job once")) as ReadyJob]);
                (false, true)
            }
        }
    });
    if ready {
        job.expect("ready job")();
    }
    if start {
        start_lookup_or_compile();
    }
}

fn finish(result: Option<Retained<AnyObject>>) {
    let previous = PREPARED
        .with(|prepared| std::mem::replace(&mut *prepared.borrow_mut(), Prepared::Ready(result)));
    let Prepared::Waiting(jobs) = previous else {
        return;
    };
    for job in jobs {
        job();
    }
}

fn finish_error(message: &str) {
    log::warn!("kumiko/webview: content blocking disabled: {message}");
    finish(None);
}

fn finish_on_main(result: Option<Retained<AnyObject>>) {
    if MainThreadMarker::new().is_some() {
        finish(result);
        return;
    }
    let result = result.map(SendableList);
    DispatchQueue::main().exec_async(move || {
        finish(result.map(|list| list.0));
    });
}

fn finish_error_on_main(message: String) {
    DispatchQueue::main().exec_async(move || finish_error(&message));
}

fn start_lookup_or_compile() {
    if !webkit() {
        finish_error("WebKit could not be loaded");
        return;
    }
    let Some(store) = default_store() else {
        finish_error("WKContentRuleListStore defaultStore is unavailable");
        return;
    };
    let wanted = NSString::from_str(&ruleset_identifier());
    let found = block2::RcBlock::new(move |list: *mut AnyObject, _error: *mut AnyObject| {
        // SAFETY: WebKit passes a live WKContentRuleList or null for the
        // duration of its completion callback.
        if let Some(list) = unsafe { Retained::retain(list) } {
            finish_on_main(Some(list));
            return;
        }
        // A lookup miss is expected on first run. Compilation is started on
        // main explicitly rather than assuming which queue WebKit used for
        // this completion block.
        DispatchQueue::main().exec_async(start_compile);
    });
    // SAFETY: documented WKContentRuleListStore lookup, invoked on the main
    // thread. A miss has no object and falls through to compilation; its
    // error is not separate failure because the store is expected to be empty
    // on first run.
    unsafe {
        let _: () = msg_send![
            &store,
            lookUpContentRuleListForIdentifier: &*wanted,
            completionHandler: &*found
        ];
    }
}

fn start_compile() {
    let Some(store) = default_store() else {
        finish_error("WKContentRuleListStore defaultStore is unavailable");
        return;
    };
    let wanted = NSString::from_str(&ruleset_identifier());
    let json = NSString::from_str(RULES_JSON);
    let compiled = block2::RcBlock::new(move |list: *mut AnyObject, error: *mut AnyObject| {
        // SAFETY: WebKit passes a live WKContentRuleList or null for
        // the duration of its completion callback; error is NSError.
        if let Some(list) = unsafe { Retained::retain(list) } {
            finish_on_main(Some(list));
        } else {
            finish_error_on_main(error_description(error));
        }
    });
    // SAFETY: documented WKContentRuleListStore compilation, invoked on the
    // main thread. The exact identifier carries the bundled content hash, so
    // an intact cached list is reused while changed rules compile separately.
    unsafe {
        let _: () = msg_send![
            &store,
            compileContentRuleListForIdentifier: &*wanted,
            encodedContentRuleList: &*json,
            completionHandler: &*compiled
        ];
    }
}

fn default_store() -> Option<Retained<AnyObject>> {
    if !webkit() {
        return None;
    }
    let cls = class(c"WKContentRuleListStore")?;
    // SAFETY: WebKit's documented +[WKContentRuleListStore defaultStore]
    // API (macOS 10.13+), used on the main thread.
    unsafe { msg_send![cls, defaultStore] }
}

fn error_description(error: *mut AnyObject) -> String {
    if error.is_null() {
        return "unknown content-rule-list compilation error".to_owned();
    }
    // SAFETY: the completion contract passes an NSError or null.
    let description: Retained<NSString> = unsafe { msg_send![error, localizedDescription] };
    description.to_string()
}

fn ruleset_identifier() -> String {
    static HASH: OnceLock<u64> = OnceLock::new();
    let hash = *HASH.get_or_init(|| fnv1a64(RULES_JSON.as_bytes()));
    format!("{RULESET_ID_PREFIX}.{hash:016x}")
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::{fnv1a64, ruleset_identifier};

    #[test]
    fn ruleset_identifier_is_stable_and_content_scoped() {
        assert_eq!(fnv1a64(b""), 0xcbf29ce484222325);
        assert_eq!(ruleset_identifier(), ruleset_identifier());
        assert!(ruleset_identifier().starts_with("com.example.kumiko.content-blocking.v1."));
    }
}
