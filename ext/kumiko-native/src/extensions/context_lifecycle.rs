use objc2::{
    msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSDictionary, NSError, NSString, NSURL};

use super::{
    EXTENSION_RUNTIME, ExtensionRuntime, GRANTED_EXPLICITLY, KumikoExtensionWindow, TabRegistry,
    close_context_tab_state,
    objc_collections::{object_description, set_objects},
    run_on_main, sync_context_tab_state,
    unsupported_apis::apply_unsupported_apis,
};
use crate::extension_store::ExtensionRecord;
use crate::webview::class;

/// Grants exactly the persisted install-time consent on a fresh context. The
/// granted and denied dictionaries are emptied first, so neither WebKit state
/// nor a stale package can widen what the user accepted; optional permissions
/// and host patterns are never granted.
///
/// # Safety
///
/// All objects must be live public WKWebExtension objects on the main thread.
pub(super) unsafe fn prepare_and_load_context(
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

pub(super) fn unload_extension_on_main(id: &str) -> Result<(), String> {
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
