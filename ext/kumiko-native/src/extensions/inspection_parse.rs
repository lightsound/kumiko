use std::{path::Path, sync::mpsc, time::Duration};

use block2::RcBlock;
use objc2::{
    msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSString, NSURL};

use super::{
    objc_collections::{match_pattern_strings, object_description, permission_strings},
    run_on_main, web_extension_available,
};
use crate::webview::class;

#[derive(Clone, Debug, Default)]
pub(super) struct ParsedExtensionAccess {
    pub(super) required_permissions: Vec<String>,
    pub(super) required_host_patterns: Vec<String>,
    pub(super) optional_permissions: Vec<String>,
    pub(super) optional_host_patterns: Vec<String>,
    pub(super) display_name: Option<String>,
    pub(super) display_version: Option<String>,
    pub(super) all_urls_matches_file: bool,
}

/// Parses the staged package with WebKit without creating or loading a
/// context. Inspection uses WebKit's own canonical permission/match-pattern
/// sets because those are exactly what a later context can request; parsing
/// alone does not inject, emit events or write extension storage.
pub(super) fn parse_extension_for_inspection(
    package_dir: &Path,
) -> Result<ParsedExtensionAccess, String> {
    if !web_extension_available() {
        return Err("WKWebExtension is unavailable on this macOS version".to_owned());
    }
    let path = package_dir.to_path_buf();
    let (sender, receiver) = mpsc::channel();
    run_on_main(move || {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        let completion = RcBlock::new(
            move |extension_ptr: *mut AnyObject, error_ptr: *mut AnyObject| {
                // SAFETY: WebKit completion objects are live on the main thread
                // for the duration of this callback.
                let result = unsafe {
                    if let Some(error) = error_ptr.as_ref() {
                        Err(object_description(error))
                    } else if let Some(extension) = Retained::retain(extension_ptr) {
                        let requested: Option<Retained<AnyObject>> =
                            msg_send![&extension, requestedPermissions];
                        let optional: Option<Retained<AnyObject>> =
                            msg_send![&extension, optionalPermissions];
                        let required_patterns: Option<Retained<AnyObject>> =
                            msg_send![&extension, allRequestedMatchPatterns];
                        let optional_patterns: Option<Retained<AnyObject>> =
                            msg_send![&extension, optionalPermissionMatchPatterns];
                        let all_urls: Option<Retained<AnyObject>> = msg_send![
                            class(c"WKWebExtensionMatchPattern")
                                .expect("checked by web_extension_available"),
                            allURLsMatchPattern
                        ];
                        let file_url =
                            NSURL::URLWithString(&NSString::from_str("file:///etc/passwd"));
                        let all_urls_matches_file = all_urls.is_some_and(|pattern| {
                            file_url.is_some_and(|url| {
                                let matches: Bool = msg_send![&*pattern, matchesURL: &*url];
                                matches.as_bool()
                            })
                        });
                        Ok(ParsedExtensionAccess {
                            required_permissions: requested
                                .as_deref()
                                .map_or_else(Vec::new, |set| permission_strings(set)),
                            required_host_patterns: required_patterns
                                .as_deref()
                                .map_or_else(Vec::new, |set| match_pattern_strings(set)),
                            optional_permissions: optional
                                .as_deref()
                                .map_or_else(Vec::new, |set| permission_strings(set)),
                            optional_host_patterns: optional_patterns
                                .as_deref()
                                .map_or_else(Vec::new, |set| match_pattern_strings(set)),
                            display_name: {
                                let value: Option<Retained<NSString>> =
                                    msg_send![&extension, displayName];
                                value
                                    .map(|value| value.to_string())
                                    .filter(|value| !value.is_empty())
                            },
                            display_version: {
                                let value: Option<Retained<NSString>> =
                                    msg_send![&extension, displayVersion];
                                value
                                    .map(|value| value.to_string())
                                    .filter(|value| !value.is_empty())
                            },
                            all_urls_matches_file,
                        })
                    } else {
                        Err("WKWebExtension loading returned no extension".to_owned())
                    }
                };
                let _ = sender.send(result);
            },
        );
        // SAFETY: documented public WKWebExtension parse API; no context is
        // created or loaded from the object.
        unsafe {
            let _: () = msg_send![
                class(c"WKWebExtension").expect("checked by web_extension_available"),
                extensionWithResourceBaseURL: &*url,
                completionHandler: &*completion
            ];
        }
        Ok(())
    })?;
    receiver
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| "the extension package did not finish parsing".to_owned())?
}
