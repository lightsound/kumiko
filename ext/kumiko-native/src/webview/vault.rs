//! Per-webview password-vault capture and save/update/never-save flow.
//!
//! The trust boundary is deliberately narrow: a page may forge the whole JSON
//! body, so only the fact that a bounded username/password pair arrived is
//! page-controlled. WebKit's frameInfo supplies the origin, the main-frame bit
//! is mandatory, and all secrets stop here. They are never emitted as component
//! events or forwarded to TypeScript.

use std::{
    borrow::Cow,
    cell::{Cell, RefCell},
    rc::Rc,
    time::{Duration, Instant},
};

use dispatch2::{DispatchQueue, DispatchTime, MainThreadBound};
use nsh_core::JsonValue;
use nsh_platform_macos::ComponentContext;
use objc2::{
    MainThreadMarker, msg_send, rc::Retained, rc::Weak, runtime::AnyObject, runtime::Bool,
};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSAlertSecondButtonReturn, NSModalResponse,
};
use objc2_foundation::NSString;
use serde::Deserialize;
use serde_json::json;
use zeroize::Zeroizing;

use crate::vault::{
    self, KeychainError, RateLimiter, VaultOrigin, origin_from_security_origin, origin_from_url,
    pending_expired, valid_capture_fields,
};

use super::dialogs;

const MESSAGE_TYPE: &str = "kumiko:vaultSubmit";
const VAULT_MESSAGE_PREFIX: &str = "kumiko:vault";
const MAX_VAULT_MESSAGE_BYTES: usize = 10_000;
const MESSAGE_RATE_LIMIT: usize = 12;
const MESSAGE_RATE_WINDOW: Duration = Duration::from_secs(10);
const PROMPT_DELAY: Duration = Duration::from_millis(900);

#[derive(Clone, Copy, PartialEq, Eq)]
enum PendingStage {
    Lookup,
    Ready,
    Prompting,
}

struct PendingCapture {
    id: u64,
    origin: VaultOrigin,
    username: String,
    password: Zeroizing<String>,
    created: Instant,
    stage: PendingStage,
    update: bool,
}

struct VaultInner {
    cx: ComponentContext,
    incognito: Cell<bool>,
    shutdown: Cell<bool>,
    web: RefCell<Option<Weak<AnyObject>>>,
    pending: RefCell<Option<PendingCapture>>,
    prompt_alert: RefCell<Option<Retained<NSAlert>>>,
    sequence: Cell<u64>,
    messages: RefCell<RateLimiter>,
}

/// One component instance's vault service. The object itself is cheap to
/// clone for delegate callbacks; all state is component-local except the
/// process-wide non-secret never-save list and the keychain.
#[derive(Clone)]
pub struct Vault {
    inner: Rc<VaultInner>,
}

impl Vault {
    pub fn new(cx: ComponentContext) -> Self {
        Self {
            inner: Rc::new(VaultInner {
                cx,
                incognito: Cell::new(false),
                shutdown: Cell::new(false),
                web: RefCell::new(None),
                pending: RefCell::new(None),
                prompt_alert: RefCell::new(None),
                sequence: Cell::new(0),
                messages: RefCell::new(RateLimiter::new(MESSAGE_RATE_LIMIT, MESSAGE_RATE_WINDOW)),
            }),
        }
    }

    pub fn set_incognito(&self, incognito: bool) {
        self.inner.incognito.set(incognito);
        if incognito {
            self.clear_pending();
        }
    }

    /// Handles a page bridge body. The return value is true for every vault
    /// namespaced message, including malformed ones: vault input is consumed
    /// at the native boundary and is never forwarded as a generic message.
    pub fn handle_script_message(&self, web: &AnyObject, message: &AnyObject, data: &str) -> bool {
        // Incognito is inert at the boundary. Namespace recognition still has
        // to decode JSON string escapes (for example, a page can encode the
        // colon in the type), so parse here too; the boundary is that the pair
        // is consumed/destroyed locally and can never become a prompt or a
        // generic TypeScript message.
        let parsed = parse_vault_message(data);
        let Some(parsed) = parsed else {
            return false;
        };
        if self.inner.shutdown.get() || self.inner.incognito.get() {
            if let Some((_, password)) = parsed {
                drop(Zeroizing::new(password));
            }
            return true;
        }
        if !self.inner.messages.borrow_mut().admit_at(Instant::now()) {
            return true;
        }
        let Some((username, password)) = parsed else {
            return true;
        };
        let password = Zeroizing::new(password);
        if password.is_empty() {
            return true;
        }
        if !valid_capture_fields(&username, &password) || !main_frame_message(message) {
            return true;
        }
        let Ok(origin) = message_security_origin(message) else {
            return true;
        };
        if never_save_contains(&origin) {
            return true;
        }

        *self.inner.web.borrow_mut() = Some(Weak::from(web));
        // A newer capture supersedes an older pending credential. Clearing
        // first also closes a visible prompt through its real Not Now button;
        // that completion finds no matching pending id and cannot save anything.
        self.clear_pending();
        let id = self.inner.sequence.get() + 1;
        self.inner.sequence.set(id);
        let capture = PendingCapture {
            id,
            origin: origin.clone(),
            username: username.clone(),
            password,
            created: Instant::now(),
            stage: PendingStage::Lookup,
            update: false,
        };
        *self.inner.pending.borrow_mut() = Some(capture);
        let lookup = LookupJob {
            id,
            origin,
            username,
        };
        lookup.start(&self.inner);
        true
    }

    /// Main-frame navigations away from the pending capture's exact origin
    /// destroy it. Downloads and cancelled/new-window actions never reach this
    /// hook because they did not navigate the document away.
    pub fn note_navigation_target(&self, url: &str) {
        let away = {
            let pending = self.inner.pending.borrow();
            pending
                .as_ref()
                .is_some_and(|pending| match origin_from_url(url) {
                    Ok(origin) => origin != pending.origin,
                    Err(_) => true,
                })
        };
        if away {
            self.clear_pending();
        }
    }

    /// A redirect can finish on a different origin than the form action. The
    /// committed URL is the final navigation-away check.
    pub fn note_committed_url(&self, url: &str) {
        self.note_navigation_target(url);
    }

    pub fn process_terminated(&self) {
        self.clear_pending();
    }

    pub fn shutdown(&self) {
        self.inner.shutdown.set(true);
        self.clear_pending();
    }

    /// Answers a currently visible prompt through its real AppKit button. The
    /// command carries a choice and prompt id only, never a credential.
    pub fn answer_save_response(&self, id: u64, choice: &str) -> bool {
        let index = match choice {
            "accept" => 0usize,
            "never" => 1,
            "notNow" => 2,
            _ => return false,
        };
        let valid =
            self.inner.pending.borrow().as_ref().is_some_and(|pending| {
                pending.id == id && pending.stage == PendingStage::Prompting
            });
        if !valid {
            return false;
        }
        let Some(alert) = self.inner.prompt_alert.borrow().clone() else {
            return false;
        };
        click_alert_button(&alert, index)
    }

    /// Emits an attributes-only exact-origin status event: counts, booleans
    /// and origin metadata only. The scan runs off the main thread.
    pub fn status(&self, args: &JsonValue) {
        let Some(origin) = command_origin(args) else {
            emit_error(&self.inner.cx, "invalid-origin", None);
            return;
        };
        let never_save = never_save_contains(&origin);
        let pending = self
            .inner
            .pending
            .borrow()
            .as_ref()
            .is_some_and(|pending| pending.origin == origin);
        let event_origin = origin.canonical().to_owned();
        run_keychain_job(
            &self.inner,
            move || vault::keychain_count_for_origin(&origin),
            move |inner, result| match result {
                Ok(count) => inner.cx.emit(
                    "vaultState",
                    json!({
                        "action": "status",
                        "origin": event_origin,
                        "count": count,
                        "neverSave": never_save,
                        "pending": pending,
                    }),
                ),
                Err(error) => emit_error(&inner.cx, "keychain-status", Some(error)),
            },
        );
    }

    /// Resets one exact origin only: removes its non-secret never-save entry
    /// and deletes the vault items whose attributes exactly match that origin.
    /// There is intentionally no unscoped vault wipe command.
    pub fn reset_origin(&self, args: &JsonValue) {
        let Some(origin) = command_origin(args) else {
            emit_error(&self.inner.cx, "invalid-origin", None);
            return;
        };
        if self
            .inner
            .pending
            .borrow()
            .as_ref()
            .is_some_and(|pending| pending.origin == origin)
        {
            self.clear_pending();
        }
        if let Err(error) = forget_never_save(&origin) {
            log::warn!("kumiko/webview: never-save metadata removal failed: {error}");
            emit_error(&self.inner.cx, "never-save-store", None);
        }
        let event_origin = origin.canonical().to_owned();
        run_keychain_job(
            &self.inner,
            move || {
                let accounts = vault::keychain_accounts_for_origin(&origin)?;
                let mut deleted = 0usize;
                for account in accounts {
                    if vault::keychain_delete_password(&origin, &account)? {
                        deleted += 1;
                    }
                }
                Ok(deleted)
            },
            move |inner, result: Result<usize, KeychainError>| match result {
                Ok(count) => inner.cx.emit(
                    "vaultState",
                    json!({
                        "action": "reset",
                        "origin": event_origin,
                        "count": count,
                    }),
                ),
                Err(error) => emit_error(&inner.cx, "keychain-reset", Some(error)),
            },
        );
    }

    fn clear_pending(&self) {
        // Drop the secret first, then close any visible prompt through its
        // real Not Now button. Because the pending id is already gone, that
        // completion can never turn into a save/update/never decision.
        *self.inner.pending.borrow_mut() = None;
        self.dismiss_visible_prompt();
    }

    fn dismiss_visible_prompt(&self) {
        let alert = self.inner.prompt_alert.borrow().clone();
        if let Some(alert) = alert {
            let _ = click_alert_button(&alert, 2);
        }
    }
}

struct LookupJob {
    id: u64,
    origin: VaultOrigin,
    username: String,
}

struct LookupResult {
    id: u64,
    existing: Result<Option<Zeroizing<Vec<u8>>>, KeychainError>,
}

impl LookupJob {
    fn start(self, inner: &Rc<VaultInner>) {
        run_keychain_job(
            inner,
            move || {
                let existing = vault::keychain_read_password(&self.origin, &self.username);
                LookupResult {
                    id: self.id,
                    existing,
                }
            },
            |inner, result| complete_lookup(inner, result),
        );
    }
}

fn complete_lookup(inner: &Rc<VaultInner>, result: LookupResult) {
    if inner.shutdown.get() || inner.incognito.get() {
        return;
    }
    let current = {
        let pending = inner.pending.borrow();
        pending.as_ref().is_some_and(|pending| {
            pending.id == result.id
                && pending.stage == PendingStage::Lookup
                && !pending_expired(pending.created, Instant::now())
        })
    };
    if !current {
        return;
    }
    let existing = match result.existing {
        Ok(existing) => existing,
        Err(error) => {
            *inner.pending.borrow_mut() = None;
            emit_error(&inner.cx, "keychain-read", Some(error));
            return;
        }
    };
    let same = {
        let pending = inner.pending.borrow();
        pending.as_ref().is_some_and(|pending| {
            pending.id == result.id
                && existing
                    .as_ref()
                    .is_some_and(|password| password.as_slice() == pending.password.as_bytes())
        })
    };
    if same {
        *inner.pending.borrow_mut() = None;
        return;
    }
    let update = existing.is_some();
    {
        let mut pending = inner.pending.borrow_mut();
        let Some(pending) = pending.as_mut() else {
            return;
        };
        if pending.id != result.id {
            return;
        }
        pending.update = update;
        pending.stage = PendingStage::Ready;
    }
    schedule_prompt(inner, result.id);
}

fn schedule_prompt(inner: &Rc<VaultInner>, id: u64) {
    let weak = Rc::downgrade(inner);
    let when = DispatchTime::NOW.time(PROMPT_DELAY.as_nanos() as i64);
    let mtm = MainThreadMarker::new().expect("vault prompt scheduling runs on the main thread");
    let weak = MainThreadBound::new(weak, mtm);
    if let Err(error) = DispatchQueue::main().after(when, move || {
        let mtm = MainThreadMarker::new().expect("main queue");
        let weak = weak.into_inner(mtm);
        let Some(inner) = weak.upgrade() else {
            return;
        };
        present_prompt(&inner, id);
    }) {
        log::warn!("kumiko/webview: vault prompt could not be scheduled: {error:?}");
    }
}

fn present_prompt(inner: &Rc<VaultInner>, id: u64) {
    if inner.shutdown.get() || inner.incognito.get() {
        return;
    }
    let (origin, username, update) = {
        let mut pending = inner.pending.borrow_mut();
        let Some(pending) = pending.as_mut() else {
            return;
        };
        if pending.id != id
            || pending.stage != PendingStage::Ready
            || pending_expired(pending.created, Instant::now())
        {
            return;
        }
        pending.stage = PendingStage::Prompting;
        (
            pending.origin.clone(),
            pending.username.clone(),
            pending.update,
        )
    };
    let Some(web) = inner.web.borrow().as_ref().and_then(Weak::load) else {
        *inner.pending.borrow_mut() = None;
        return;
    };
    let mtm = MainThreadMarker::new().expect("vault prompt runs on the main thread");
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(if update {
        "Update password?"
    } else {
        "Save password?"
    }));
    let username = display_username(&username);
    let informative = if username.is_empty() {
        format!(
            "{} this password on {}?",
            if update { "Update" } else { "Save" },
            origin.canonical()
        )
    } else {
        format!(
            "{} the password for “{}” on {}?",
            if update { "Update" } else { "Save" },
            username,
            origin.canonical()
        )
    };
    alert.setInformativeText(&NSString::from_str(&informative));
    alert.addButtonWithTitle(&NSString::from_str(if update { "Update" } else { "Save" }));
    alert.addButtonWithTitle(&NSString::from_str("Never for This Site"));
    alert.addButtonWithTitle(&NSString::from_str("Not Now"));
    *inner.prompt_alert.borrow_mut() = Some(alert.clone());
    inner.cx.emit(
        "vaultSavePrompt",
        json!({
            "id": id,
            "origin": origin.canonical(),
            "username": username,
            "update": update,
        }),
    );
    let completion_inner = inner.clone();
    dialogs::present_without_test_dismissal(&alert, &web, move |response| {
        prompt_answered(&completion_inner, id, response);
    });
}

fn prompt_answered(inner: &Rc<VaultInner>, id: u64, response: NSModalResponse) {
    let pending = {
        let mut slot = inner.pending.borrow_mut();
        match slot.as_ref() {
            Some(pending) if pending.id == id => slot.take(),
            _ => None,
        }
    };
    *inner.prompt_alert.borrow_mut() = None;
    let Some(pending) = pending else {
        return;
    };
    if pending_expired(pending.created, Instant::now())
        || inner.shutdown.get()
        || inner.incognito.get()
    {
        return;
    }
    if response == NSAlertFirstButtonReturn {
        save_pending(inner, pending);
    } else if response == NSAlertSecondButtonReturn {
        never_pending(inner, pending);
    } else {
        inner.cx.emit(
            "vaultState",
            json!({
                "action": "notNow",
                "origin": pending.origin.canonical(),
            }),
        );
    }
}

fn save_pending(inner: &Rc<VaultInner>, pending: PendingCapture) {
    let event_origin = pending.origin.canonical().to_owned();
    let update = pending.update;
    run_keychain_job(
        inner,
        move || {
            vault::keychain_write_password(
                &pending.origin,
                &pending.username,
                pending.password.as_bytes(),
            )
        },
        move |inner, result| match result {
            Ok(()) => inner.cx.emit(
                "vaultState",
                json!({
                    "action": if update { "updated" } else { "saved" },
                    "origin": event_origin,
                    "update": update,
                }),
            ),
            Err(error) => emit_error(&inner.cx, "keychain-write", Some(error)),
        },
    );
}

fn never_pending(inner: &Rc<VaultInner>, pending: PendingCapture) {
    let insert = {
        let mut store = shared_store();
        store.insert(&pending.origin)
    };
    if let Err(error) = insert {
        log::warn!("kumiko/webview: never-save metadata write failed: {error}");
        emit_error(&inner.cx, "never-save-store", None);
    }
    inner.cx.emit(
        "vaultState",
        json!({
            "action": "neverSave",
            "origin": pending.origin.canonical(),
        }),
    );
}

fn run_keychain_job<T, Work, Done>(inner: &Rc<VaultInner>, work: Work, done: Done)
where
    T: Send + 'static,
    Work: Send + FnOnce() -> T + 'static,
    Done: Send + FnOnce(&Rc<VaultInner>, T) + 'static,
{
    let mtm = MainThreadMarker::new().expect("vault keychain jobs start on the main thread");
    let inner_bound = MainThreadBound::new(inner.clone(), mtm);
    let queue = DispatchQueue::global_queue(dispatch2::GlobalQueueIdentifier::QualityOfService(
        dispatch2::DispatchQoS::Default,
    ));
    queue.exec_async(move || {
        let result = work();
        DispatchQueue::main().exec_async(move || {
            let mtm = MainThreadMarker::new().expect("main queue");
            let inner = inner_bound.into_inner(mtm);
            if !inner.shutdown.get() {
                done(&inner, result);
            }
        });
    });
}

#[derive(Deserialize)]
struct VaultWireMessage<'a> {
    #[serde(rename = "type")]
    kind: Cow<'a, str>,
    username: Option<Cow<'a, str>>,
    password: Option<Cow<'a, str>>,
}

fn parse_vault_message(data: &str) -> Option<Option<(String, String)>> {
    // Namespace recognition must be fail-closed even when a malicious body
    // hides every ASCII byte of the type behind JSON unicode escapes. Such a
    // body cannot be identified by substring search. Oversized or malformed
    // object-shaped bodies are therefore consumed as potentially vault-shaped;
    // object-shaped malformed JSON has no useful generic-TS semantics anyway.
    let object_shaped = data.trim_start().starts_with('{');
    if data.len() > MAX_VAULT_MESSAGE_BYTES {
        return object_shaped.then_some(None);
    }
    let Ok(value) = serde_json::from_str::<VaultWireMessage<'_>>(data) else {
        return object_shaped.then_some(None);
    };
    if !value.kind.starts_with(VAULT_MESSAGE_PREFIX) {
        return None;
    }
    if value.kind != MESSAGE_TYPE {
        return Some(None);
    }
    match (value.username, value.password) {
        (Some(username), Some(password)) => {
            // Cow::into_owned moves an already-owned string instead of copying
            // it. Borrowed strings point at the zeroized bridge body rather
            // than a second serde_json::Value allocation.
            Some(Some((username.into_owned(), password.into_owned())))
        }
        _ => Some(None),
    }
}

fn main_frame_message(message: &AnyObject) -> bool {
    // SAFETY: public WKScriptMessage.frameInfo and WKFrameInfo.isMainFrame.
    unsafe {
        let frame: Option<Retained<AnyObject>> = msg_send![message, frameInfo];
        let Some(frame) = frame else {
            return false;
        };
        let main: Bool = msg_send![&frame, isMainFrame];
        main.as_bool()
    }
}

fn message_security_origin(message: &AnyObject) -> Result<VaultOrigin, crate::vault::OriginError> {
    // SAFETY: public WKScriptMessage.frameInfo, WKFrameInfo.securityOrigin and
    // WKSecurityOrigin protocol/host/port properties. These WebKit-owned fields
    // are the only origin input; message JSON fields are deliberately ignored.
    unsafe {
        let frame: Option<Retained<AnyObject>> = msg_send![message, frameInfo];
        let Some(frame) = frame else {
            return Err(crate::vault::OriginError::Invalid);
        };
        let origin: Option<Retained<AnyObject>> = msg_send![&frame, securityOrigin];
        let Some(origin) = origin else {
            return Err(crate::vault::OriginError::Invalid);
        };
        let protocol: Option<Retained<NSString>> = msg_send![&origin, protocol];
        let host: Option<Retained<NSString>> = msg_send![&origin, host];
        let port: isize = msg_send![&origin, port];
        let Some(protocol) = protocol else {
            return Err(crate::vault::OriginError::Invalid);
        };
        let Some(host) = host else {
            return Err(crate::vault::OriginError::Invalid);
        };
        origin_from_security_origin(&protocol.to_string(), &host.to_string(), port)
    }
}

fn command_origin(args: &JsonValue) -> Option<VaultOrigin> {
    args.get("origin")
        .and_then(|origin| origin.as_str())
        .and_then(|origin| origin_from_url(origin).ok())
}

fn never_save_contains(origin: &VaultOrigin) -> bool {
    shared_store().contains(origin)
}

fn forget_never_save(origin: &VaultOrigin) -> Result<bool, String> {
    shared_store().remove(origin)
}

fn shared_store() -> std::sync::MutexGuard<'static, vault::NeverSaveStore> {
    vault::shared_never_save()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn display_username(username: &str) -> String {
    let mut out = String::new();
    for c in username.chars().take(160) {
        // ASCII/Unicode control characters are not the only prompt-spoofing
        // risk: bidi overrides and invisible format characters can reorder or
        // hide identity text in native UI. Replace them all; the stored/login
        // username itself is unaffected.
        let unsafe_format = c.is_control()
            || matches!(
                c,
                '\u{200b}'..='\u{200f}'
                    | '\u{202a}'..='\u{202e}'
                    | '\u{2060}'..='\u{206f}'
                    | '\u{feff}'
            );
        out.push(if unsafe_format { '\u{fffd}' } else { c });
    }
    if username.chars().count() > 160 {
        out.push('…');
    }
    out
}

fn click_alert_button(alert: &Retained<NSAlert>, index: usize) -> bool {
    // SAFETY: NSAlert's documented buttons array, NSArray objectAtIndex:, and
    // NSControl performClick:. The click drives the ordinary sheet completion.
    unsafe {
        let buttons: *mut AnyObject = msg_send![&**alert, buttons];
        if buttons.is_null() {
            return false;
        }
        let button: *mut AnyObject = msg_send![buttons, objectAtIndex: index];
        if button.is_null() {
            return false;
        }
        let _: () = msg_send![button, performClick: button];
    }
    true
}

fn emit_error(cx: &ComponentContext, code: &str, error: Option<KeychainError>) {
    let mut payload = json!({ "code": code });
    if let (Some(object), Some(error)) = (payload.as_object_mut(), error) {
        object.insert("status".to_owned(), json!(error.status));
    }
    cx.emit("vaultError", payload);
}

#[cfg(test)]
mod tests {
    use super::{MAX_VAULT_MESSAGE_BYTES, display_username, parse_vault_message};

    #[test]
    fn vault_messages_are_namespaced_and_malformed_ones_are_consumed() {
        assert!(parse_vault_message("{\"type\":\"kumiko:open-tab\"}").is_none());
        assert_eq!(
            parse_vault_message(
                "{\"type\":\"kumiko:vaultSubmit\",\"username\":\"u\",\"password\":\"p\"}"
            ),
            Some(Some(("u".to_owned(), "p".to_owned())))
        );
        assert_eq!(
            parse_vault_message("{\"type\":\"kumiko:vaultSubmit\",\"username\":\"u\"}"),
            Some(None)
        );
        assert_eq!(
            parse_vault_message("{\"type\":\"kumiko:vaultUnknown\"}"),
            Some(None)
        );
        assert_eq!(
            parse_vault_message("{\"type\":\"kumiko:vaultSubmit\""),
            Some(None)
        );
        assert_eq!(parse_vault_message("{\"type\":"), Some(None));
        assert_eq!(parse_vault_message("plain text"), None);
    }

    #[test]
    fn escaped_namespace_strings_are_still_vault_messages() {
        assert_eq!(
            parse_vault_message(
                r#"{"type":"kumiko\u003avaultSubmit","username":"u","password":"p"}"#
            ),
            Some(Some(("u".to_owned(), "p".to_owned())))
        );
    }

    #[test]
    fn escaped_capture_strings_still_parse_once() {
        assert_eq!(
            parse_vault_message(
                r#"{"type":"kumiko:vaultSubmit","username":"snow-\u96ea","password":"p\"\\\u0021\u96ea"}"#
            ),
            Some(Some(("snow-雪".to_owned(), "p\"\\!雪".to_owned())))
        );
    }

    #[test]
    fn prompt_username_replaces_controls_bidi_and_invisible_formatting() {
        assert_eq!(
            display_username("a\n\u{202e}\u{200b}b"),
            "a\u{fffd}\u{fffd}\u{fffd}b"
        );
        assert_eq!(display_username(&"u".repeat(161)).chars().count(), 161);
    }

    #[test]
    fn oversized_vault_messages_fail_closed() {
        let mut data = format!(
            "{{\"type\":\"kumiko:vaultSubmit\",\"password\":\"{}\"}}",
            "p".repeat(MAX_VAULT_MESSAGE_BYTES)
        );
        data.push('x');
        assert_eq!(parse_vault_message(&data), Some(None));
        assert_eq!(
            parse_vault_message(&"x".repeat(MAX_VAULT_MESSAGE_BYTES + 1)),
            None
        );
    }
}
