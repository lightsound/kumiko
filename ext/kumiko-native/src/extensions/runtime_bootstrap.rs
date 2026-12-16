use std::{collections::HashMap, rc::Rc, time::Instant};

use objc2::{
    MainThreadMarker, msg_send,
    rc::{Allocated, Retained},
    runtime::AnyObject,
};
use objc2_foundation::{NSString, NSUUID};

use super::{
    EXTENSION_RUNTIME, ExtensionRuntime, FixtureState, KumikoExtensionControllerDelegate,
    KumikoExtensionWindow, TEST_CONTROLLER_IDENTIFIER, TabRegistry, random_uuid::random_uuid,
    services::services_result, signatures::adopt_webextension_protocols, test_fixture_configured,
    web_extension_available,
};
use crate::extension_store;
use crate::webview::class;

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
