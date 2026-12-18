use objc2::rc::Retained;
use objc2_foundation::{NSString, NSURL};

use super::{
    EXTENSION_RUNTIME, ExtensionRuntime, GRANTED_EXPLICITLY, KumikoExtensionWindow, TabRegistry,
    close_context_tab_state,
    objc_collections::{match_pattern_string, object_description, set_objects},
    run_on_main, sync_context_tab_state,
    unsupported_apis::apply_unsupported_apis,
    webkit_types::{MatchPattern, WebExtension, WebExtensionContext, WebExtensionController},
};
use crate::extension_store::ExtensionRecord;

/// Grants exactly the persisted install-time consent on a fresh context. The
/// granted and denied dictionaries are emptied first, so neither WebKit state
/// nor a stale package can widen what the user accepted; optional permissions
/// and host patterns are never granted.
///
/// Called on the main thread with kumiko's adapter state. The context's
/// unloaded-phase configuration is type-proven by the
/// `UnloadedWebExtensionContext` wrapper.
pub(super) fn prepare_and_load_context(
    controller: &WebExtensionController,
    window: &Retained<KumikoExtensionWindow>,
    registry: &TabRegistry,
    record: &ExtensionRecord,
    extension_object: &WebExtension,
) -> Result<Retained<WebExtensionContext>, String> {
    let context = WebExtensionContext::for_extension(extension_object)
        .ok_or_else(|| "WKWebExtensionContext missing".to_owned())?;
    let identifier = record.id.to_ascii_lowercase();
    context.set_unique_identifier(&NSString::from_str(&identifier));
    let origin = format!("webkit-extension://{identifier}/");
    if let Some(base_url) = NSURL::URLWithString(&NSString::from_str(&origin)) {
        context.set_base_url(&base_url);
    } else {
        return Err("the extension origin could not be constructed".to_owned());
    }
    context.set_has_access_to_private_data(false);
    apply_unsupported_apis(&context);
    context.clear_permission_and_match_pattern_dictionaries();

    let requested = extension_object.requested_permissions();
    if let Some(requested) = requested {
        for permission in set_objects(&requested) {
            let name = object_description(&permission);
            if record
                .required_permissions
                .iter()
                .any(|allowed| allowed == &name)
                && let Some(permission) = permission.downcast_ref::<NSString>()
            {
                context.set_permission_status(GRANTED_EXPLICITLY, permission);
            }
        }
    }

    let requested_patterns = extension_object.all_requested_match_patterns();
    if let Some(requested_patterns) = requested_patterns {
        for pattern in set_objects(&requested_patterns) {
            let name = match_pattern_string(&pattern);
            if record
                .required_host_patterns
                .iter()
                .any(|allowed| allowed == &name)
                && let Some(pattern) = MatchPattern::cast(&pattern)
            {
                context.set_match_pattern_status(GRANTED_EXPLICITLY, pattern);
            }
        }
    }

    let context = context.into_context();
    controller.load_context(&context)?;
    // SAFETY: `context` is a checked, just-loaded WKWebExtensionContext;
    // `window`/`registry` are kumiko's main-thread adapter state per the
    // replay function's own contract.
    unsafe {
        sync_context_tab_state(&context, window, registry);
    }
    Ok(context)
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
    // SAFETY: `context` is a checked WKWebExtensionContext; the tab replay
    // sends operate on kumiko's main-thread adapter state per the replay
    // functions' own contracts.
    unsafe {
        close_context_tab_state(&context, &runtime.registry);
    }
    if let Err(error) = runtime.controller.unload_context(&context) {
        // SAFETY: same checked context and adapter state as above.
        unsafe {
            sync_context_tab_state(&context, &runtime.window, &runtime.registry);
        }
        return Err(error);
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
