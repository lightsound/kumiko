use objc2::{
    DefinedClass, MainThreadMarker, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyObject, Bool},
};

use super::{EXTENSION_RUNTIME, ExtensionRuntime, KumikoExtensionTab};

/// Marks `tab` active because the browser shell said so. Activation is never
/// inferred from registration order: the native component receives kumiko's
/// selection as a prop, and this is the only path that emits activation.
fn activate_tab(runtime: &ExtensionRuntime, tab: &Retained<KumikoExtensionTab>) {
    let previous = runtime.registry.active_tab();
    if previous
        .as_ref()
        .is_some_and(|previous| std::ptr::eq(&**previous, &**tab))
    {
        return;
    }
    *runtime.registry.active.borrow_mut() = Weak::from(tab);

    // SAFETY: documented controller lifecycle method. WebKit's activation
    // path itself reevaluates selection/highlighting from the tab adapter;
    // with kumiko's single logical window a separate select/deselect pair
    // would only duplicate those events.
    unsafe {
        if let Some(previous_tab) = previous.as_ref() {
            let _: () = msg_send![
                &runtime.controller,
                didActivateTab: &**tab,
                previousActiveTab: &**previous_tab
            ];
        } else {
            let _: () = msg_send![
                &runtime.controller,
                didActivateTab: &**tab,
                previousActiveTab: std::ptr::null::<AnyObject>()
            ];
        }
    }
}

/// Registers a normal-browser webview as one extension tab. Incognito views
/// intentionally never register, even in later milestone iterations.
pub(crate) fn register_tab(
    web: &AnyObject,
    incognito: bool,
    order_key: f64,
    browser_active: bool,
) -> Option<Retained<KumikoExtensionTab>> {
    if incognito {
        return None;
    }
    let mtm = MainThreadMarker::new()?;
    EXTENSION_RUNTIME.with(|slot| {
        let runtime = slot.borrow();
        let runtime = runtime.as_ref()?;
        let tab = KumikoExtensionTab::new(
            mtm,
            web,
            &runtime.window,
            runtime.registry.clone(),
            &runtime.controller,
            order_key,
            browser_active,
        );
        runtime.registry.register(&tab);
        // SAFETY: documented controller lifecycle method. The webview exists
        // and its configuration already carries this controller; registering
        // a nil/unassociated view would poison extension messaging state.
        unsafe {
            let _: () = msg_send![&runtime.controller, didOpenTab: &*tab];
        }
        if browser_active {
            activate_tab(runtime, &tab);
        }
        Some(tab)
    })
}

/// Unregisters a live tab adapter during component teardown.
pub(crate) fn unregister_tab(tab: &Retained<KumikoExtensionTab>) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        runtime.registry.unregister(tab);
        // SAFETY: documented controller lifecycle method; the window itself
        // remains open while this component closes. The adapter's owning
        // controller is used so a future second controller cannot cross-close
        // another profile's tab.
        unsafe {
            let _: () = msg_send![
                &tab.ivars().controller,
                didCloseTab: &**tab,
                windowIsClosing: Bool::NO
            ];
        }
    });
}

/// Applies the browser shell's active-tab signal to one registered adapter.
/// Activation is transition-based: a false edge never clears the old tab by
/// itself, because per-component delivery can otherwise invent a no-active-tab
/// state in the middle of one selection change. The old activation ends when
/// another true edge activates its replacement or when close unregisters it.
pub(crate) fn set_tab_active(tab: &Retained<KumikoExtensionTab>, active: bool) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        tab.ivars().browser_active.set(active);
        if active {
            activate_tab(runtime, tab);
        }
    });
}

/// Applies the browser shell's ordering key and emits the documented move
/// lifecycle message when it changes the live extension-visible position.
pub(crate) fn set_tab_order(tab: &Retained<KumikoExtensionTab>, order_key: f64) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        let old_position = runtime.registry.position(tab);
        tab.ivars().order_key.set(order_key);
        let new_position = runtime.registry.position(tab);
        if old_position == usize::MAX || new_position == usize::MAX || old_position == new_position
        {
            return;
        }
        // SAFETY: documented controller lifecycle method. The tab remains in
        // the same one logical window; `old_position` is the API's expected
        // pre-move index.
        unsafe {
            let _: () = msg_send![
                &runtime.controller,
                didMoveTab: &**tab,
                fromIndex: old_position,
                inWindow: &*runtime.window
            ];
        }
    });
}

/// Reports deduplicated URL/title/loading transitions for a webview's tab.
pub(crate) fn note_navigation_state(web: &AnyObject, properties: usize) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        if properties == 0 {
            return;
        }
        let Some(tab) = runtime.registry.live_tabs().into_iter().find(|tab| {
            tab.ivars()
                .web
                .load()
                .is_some_and(|candidate| std::ptr::eq(&*candidate, web))
        }) else {
            return;
        };
        // SAFETY: documented controller lifecycle method; these bits are the
        // public Loading, Title and URL values from WKWebExtensionTab.h.
        unsafe {
            let _: () = msg_send![
                &runtime.controller,
                didChangeTabProperties: properties,
                forTab: &*tab
            ];
        }
    });
}
