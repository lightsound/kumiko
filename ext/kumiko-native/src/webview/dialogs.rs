//! AppKit panels for the web view's UI delegate: JavaScript dialogs, file
//! pickers and media capture permission. Completion handlers are copied when
//! a sheet answers later, and every one is called exactly once.

use std::{cell::RefCell, collections::HashMap, rc::Rc};

use dispatch2::{DispatchQueue, DispatchTime};
use objc2::{MainThreadMarker, msg_send, rc::Retained, runtime::AnyObject};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSModalResponse, NSModalResponseOK, NSTextField, NSWindow,
};
use objc2_foundation::{NSArray, NSPoint, NSRect, NSSize, NSString, NSURL};

fn window(web: &AnyObject) -> Option<Retained<NSWindow>> {
    // SAFETY: NSView's documented `window` property.
    unsafe { msg_send![web, window] }
}

fn marker() -> MainThreadMarker {
    MainThreadMarker::new().expect("WebKit delegate callbacks run on the main thread")
}

thread_local! {
    /// Sheets being shown. The list owns the alert while AppKit does, so the
    /// completion block never has to own it back (which would be a cycle).
    static SHOWN_ALERTS: RefCell<Vec<Retained<NSAlert>>> = RefCell::new(Vec::new());
}

fn take_alert(key: usize) -> Option<Retained<NSAlert>> {
    SHOWN_ALERTS.with(|alerts| {
        let mut alerts = alerts.borrow_mut();
        let at = alerts
            .iter()
            .position(|alert| &**alert as *const NSAlert as usize == key)?;
        Some(alerts.remove(at))
    })
}

/// Schedules the first button's press in debug test runs that ask for it.
/// Real apps never set the variable; it exists so automated runs do not leave
/// a modal JavaScript dialog hanging forever.
fn auto_dismiss_in_tests(alert: &Retained<NSAlert>, button_index: usize) {
    if !cfg!(debug_assertions) || std::env::var_os("KUMIKO_WEBVIEW_TEST_DIALOGS").is_none() {
        return;
    }
    let mtm = marker();
    let alert = dispatch2::MainThreadBound::new(alert.clone(), mtm);
    let when = DispatchTime::NOW.time(250_000_000);
    if let Err(error) = DispatchQueue::main().after(when, move || {
        let mtm = marker();
        let alert = alert.get(mtm);
        // SAFETY: `buttons` is the documented array of the alert's buttons,
        // `objectAtIndex:` the documented NSArray accessor, and `performClick:`
        // documented NSControl API. The closure is retained until it runs on
        // the main queue, so the alert and its button tree are alive.
        unsafe {
            let buttons: *mut AnyObject = msg_send![&**alert, buttons];
            let button: *mut AnyObject = msg_send![buttons, objectAtIndex: button_index];
            if !button.is_null() {
                let _: () = msg_send![button, performClick: button];
            }
        }
    }) {
        log::warn!("webview dialog test dismissal could not be scheduled: {error:?}");
    }
}

/// Runs `alert` as a sheet where the web view has a window, else application
/// modal. `finish` runs exactly once with the alert's modal response.
fn present(alert: &Retained<NSAlert>, web: &AnyObject, finish: impl Fn(NSModalResponse) + 'static) {
    present_with_test_button(alert, web, 0, finish);
}

fn present_with_test_button(
    alert: &Retained<NSAlert>,
    web: &AnyObject,
    test_button_index: usize,
    finish: impl Fn(NSModalResponse) + 'static,
) {
    auto_dismiss_in_tests(alert, test_button_index);
    if let Some(window) = window(web) {
        let key = &**alert as *const NSAlert as usize;
        SHOWN_ALERTS.with(|alerts| alerts.borrow_mut().push(alert.clone()));
        let finish = RefCell::new(Some(finish));
        let done = block2::RcBlock::new(move |response: NSModalResponse| {
            // Kept in a local until the answer is complete: the list must not
            // drop the alert underneath its own dismissal callback.
            let _alert = take_alert(key);
            if let Some(finish) = finish.borrow_mut().take() {
                finish(response);
            }
        });
        // The block is copied by AppKit for the sheet and holds only the
        // completion state, not the alert or web view.
        alert.beginSheetModalForWindow_completionHandler(&window, Some(&*done));
    } else {
        let response = alert.runModal();
        finish(response);
    }
}

fn alert(message: &str, informative: &str) -> Retained<NSAlert> {
    let alert = NSAlert::new(marker());
    alert.setMessageText(&NSString::from_str(message));
    alert.setInformativeText(&NSString::from_str(informative));
    alert
}

/// `alert()`: one OK button; dismissal is the whole answer.
pub fn java_script_alert(web: &AnyObject, message: &str, completion: &block2::Block<dyn Fn()>) {
    let completion = completion.copy();
    let view = alert(message, "");
    view.addButtonWithTitle(&NSString::from_str("OK"));
    present(&view, web, move |_response| {
        completion.call(());
    });
}

/// `confirm()`: true for OK, false for Cancel or any other dismissal.
pub fn java_script_confirm(
    web: &AnyObject,
    message: &str,
    completion: &block2::Block<dyn Fn(objc2::runtime::Bool)>,
) {
    let completion = completion.copy();
    let view = alert(message, "");
    view.addButtonWithTitle(&NSString::from_str("OK"));
    view.addButtonWithTitle(&NSString::from_str("Cancel"));
    present(&view, web, move |response| {
        completion.call((objc2::runtime::Bool::new(
            response == NSAlertFirstButtonReturn,
        ),));
    });
}

/// `prompt()`: the field's string for OK, `nil` for Cancel or dismissal.
pub fn java_script_prompt(
    web: &AnyObject,
    prompt: &str,
    default_text: &str,
    completion: &block2::Block<dyn Fn(*mut NSString)>,
) {
    let completion = completion.copy();
    let view = alert(prompt, "");
    view.addButtonWithTitle(&NSString::from_str("OK"));
    view.addButtonWithTitle(&NSString::from_str("Cancel"));
    let field = NSTextField::textFieldWithString(&NSString::from_str(default_text), marker());
    field.setFrame(NSRect::new(
        NSPoint::new(0.0, 0.0),
        NSSize::new(280.0, 24.0),
    ));
    view.setAccessoryView(Some(&field));
    present(&view, web, move |response| {
        if response == NSAlertFirstButtonReturn {
            let value = field.stringValue();
            completion.call((&*value as *const NSString as *mut NSString,));
        } else {
            completion.call((std::ptr::null_mut(),));
        }
    });
}

const BEFORE_UNLOAD_LEAVE: isize = 0;
const BEFORE_UNLOAD_STAY: isize = 1;

fn before_unload_result(response: NSModalResponse) -> isize {
    if response == NSAlertFirstButtonReturn {
        BEFORE_UNLOAD_LEAVE
    } else {
        BEFORE_UNLOAD_STAY
    }
}

/// A beforeunload confirmation. The public API's completion enum is
/// `WKBeforeUnloadConfirmResult`: Leave = 0, Stay = 1. Leave is the
/// affirmative browser action; Stay is every cancellation or dismissal.
pub fn before_unload_confirm(
    web: &AnyObject,
    message: &str,
    completion: &block2::Block<dyn Fn(isize)>,
) {
    let completion = completion.copy();
    let title = if message.trim().is_empty() {
        "Leave this page?"
    } else {
        message
    };
    let view = alert(title, "Changes you made may not be saved.");
    view.addButtonWithTitle(&NSString::from_str("Leave"));
    view.addButtonWithTitle(&NSString::from_str("Stay"));
    present_with_test_button(&view, web, 1, move |response| {
        completion.call((before_unload_result(response),));
    });
}

/// `<input type="file">`: an application-modal open panel. Modal is enough
/// here and keeps WebKit's completion synchronous; a page file input is rare
/// and the panel itself runs the user's session.
pub fn open_panel(
    multiple: bool,
    folders: bool,
    completion: &block2::Block<dyn Fn(*mut NSArray<NSURL>)>,
) {
    // SAFETY: NSOpenPanel's documented AppKit API. It is messaged
    // dynamically because this crate does not enable objc2-app-kit's panel
    // feature for one class.
    unsafe {
        let Some(cls) = objc2::runtime::AnyClass::get(c"NSOpenPanel") else {
            completion.call((std::ptr::null_mut(),));
            return;
        };
        let panel: Retained<AnyObject> = msg_send![cls, openPanel];
        let _: () = msg_send![
            &panel,
            setAllowsMultipleSelection: objc2::runtime::Bool::new(multiple)
        ];
        let _: () = msg_send![
            &panel,
            setCanChooseDirectories: objc2::runtime::Bool::new(folders)
        ];
        let _: () = msg_send![&panel, setCanChooseFiles: objc2::runtime::Bool::YES];
        let response: NSModalResponse = msg_send![&panel, runModal];
        if response == NSModalResponseOK {
            let urls: Retained<NSArray<NSURL>> = msg_send![&panel, URLs];
            completion.call((&*urls as *const NSArray<NSURL> as *mut NSArray<NSURL>,));
        } else {
            completion.call((std::ptr::null_mut(),));
        }
    }
}

/// A getUserMedia permission prompt. The answer is remembered for this web
/// view's lifetime, keyed by origin host and capture kind.
pub fn media_permission(
    web: &AnyObject,
    host: &str,
    kind: isize,
    completion: &block2::Block<dyn Fn(isize)>,
    memory: Rc<RefCell<HashMap<(String, isize), bool>>>,
) {
    let completion = completion.copy();
    let what = match kind {
        0 => "camera",
        1 => "microphone",
        _ => "camera and microphone",
    };
    let name = if host.is_empty() { "This page" } else { host };
    let view = alert(
        &format!("“{name}” wants to use your {what}"),
        "Choose whether this page may use it during this session.",
    );
    view.addButtonWithTitle(&NSString::from_str("Allow"));
    view.addButtonWithTitle(&NSString::from_str("Deny"));
    let host = host.to_owned();
    present(&view, web, move |response| {
        // The sheet's close button is not Allow and counts as a denial.
        let granted = response == NSAlertFirstButtonReturn;
        memory.borrow_mut().insert((host.clone(), kind), granted);
        // WKPermissionDecisionGrant = 1, Deny = 2.
        completion.call((if granted { 1 } else { 2 },));
    });
}

/// A page geolocation permission prompt. Unlike WebKit's media callback,
/// this one belongs to kumiko's shim: the completion is ordinary Rust code
/// that resumes or denies the queued CoreLocation requests.
pub fn geolocation_permission(web: &AnyObject, origin: &str, finish: impl Fn(bool) + 'static) {
    let name = if origin.is_empty() {
        "This page"
    } else {
        origin
    };
    let view = alert(
        &format!("“{name}” wants to use your location"),
        "Choose whether this page may use it during this session.",
    );
    view.addButtonWithTitle(&NSString::from_str("Allow"));
    view.addButtonWithTitle(&NSString::from_str("Deny"));
    present(&view, web, move |response| {
        finish(response == NSAlertFirstButtonReturn);
    });
}

#[cfg(test)]
mod tests {
    use super::{BEFORE_UNLOAD_LEAVE, BEFORE_UNLOAD_STAY, before_unload_result};
    use objc2_app_kit::{NSAlertFirstButtonReturn, NSAlertSecondButtonReturn};

    #[test]
    fn before_unload_completion_uses_public_enum_values() {
        assert_eq!(
            before_unload_result(NSAlertFirstButtonReturn),
            BEFORE_UNLOAD_LEAVE
        );
        assert_eq!(
            before_unload_result(NSAlertSecondButtonReturn),
            BEFORE_UNLOAD_STAY
        );
        assert_eq!(before_unload_result(0), BEFORE_UNLOAD_STAY);
    }
}
