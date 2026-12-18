use std::{collections::HashMap, rc::Rc, time::Instant};

use objc2::{MainThreadMarker, msg_send};
use objc2_foundation::{NSString, NSUUID};

use super::{
    EXTENSION_RUNTIME, ExtensionRuntime, FixtureState, KumikoExtensionControllerDelegate,
    KumikoExtensionWindow, TEST_CONTROLLER_IDENTIFIER, TabRegistry,
    random_uuid::random_uuid,
    services::services_result,
    signatures::adopt_webextension_protocols,
    test_fixture_configured, web_extension_available,
    webkit_types::{WebExtensionController, WebExtensionControllerConfiguration},
};
use crate::extension_store;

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

pub(super) fn ensure_runtime() -> Result<(), String> {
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

    let identifier = controller_identifier_for_runtime()?;
    let uuid = NSUUID::from_string(&NSString::from_str(&identifier))
        .ok_or_else(|| "the extension controller identifier is not a valid UUID".to_owned())?;
    let Some(configuration) = WebExtensionControllerConfiguration::with_identifier(&uuid) else {
        return Err("WKWebExtensionControllerConfiguration could not be created".into());
    };
    let Some(controller) = WebExtensionController::with_configuration(&configuration) else {
        return Err("WKWebExtensionController could not be created".into());
    };

    let registry = Rc::new(TabRegistry::new());
    let window = KumikoExtensionWindow::new(mtm, registry.clone());
    let delegate = KumikoExtensionControllerDelegate::new(mtm, &window);
    // SAFETY: `controller` is a checked WKWebExtensionController; `delegate`
    // and `window` are kumiko's custom main-thread adapter objects and the
    // three sends are the documented delegate/window lifecycle setters.
    unsafe {
        let _: () = msg_send![&controller, setDelegate: &*delegate];
        let _: () = msg_send![&controller, didOpenWindow: &*window];
        let _: () = msg_send![&controller, didFocusWindow: &*window];
    }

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
    Ok(())
}
