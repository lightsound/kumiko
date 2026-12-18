use block2::RcBlock;
use objc2::{
    msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSError, NSString, NSURL};

use super::{
    EXTENSION_RUNTIME, ExtensionRuntime, FixtureState, close_context_tab_state, ensure_runtime,
    grants::{grant_requested_match_patterns, grant_requested_permissions},
    objc_collections::{array_objects, object_description},
    pending_load::validate_fixture_path,
    sync_context_tab_state,
    unsupported_apis::apply_unsupported_apis,
    webkit_types::WebExtension,
};
use crate::webview::class;

const TEST_EXTENSION_IDENTIFIER: &str = "B81D9F22-F1B8-4CC6-9C79-A1AE9F3B2410";
const TEST_EXTENSION_ORIGIN: &str = "webkit-extension://b81d9f22-f1b8-4cc6-9c79-a1ae9f3b2410/";

type LoadedFixtureContext = (
    Retained<AnyObject>,
    Vec<String>,
    Vec<String>,
    bool,
    Vec<String>,
);

/// Creates, grants and loads the fixture context.
///
/// # Safety
///
/// `controller` must be a live WKWebExtensionController on the main thread;
/// `extension_object` is a checked WKWebExtension.
unsafe fn load_fixture_context(
    controller: &AnyObject,
    extension_object: &WebExtension,
) -> Result<LoadedFixtureContext, String> {
    // SAFETY: documented public WKWebExtensionContext and controller APIs;
    // `extension_object` is a checked WKWebExtension.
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
            Retained::retain(extension_ptr).and_then(WebExtension::downcast),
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
        // SAFETY: `extension` is a checked WKWebExtension and `controller`
        // is the live main-thread WKWebExtensionController.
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

pub(super) fn start_fixture_load(path: String) -> Result<(), String> {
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
