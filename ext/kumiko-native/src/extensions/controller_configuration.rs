use objc2::{MainThreadMarker, msg_send, rc::Retained, runtime::AnyObject};

use super::EXTENSION_RUNTIME;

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
