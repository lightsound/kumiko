use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::NSString;

use super::{
    GRANTED_EXPLICITLY,
    objc_collections::{object_description, set_objects},
};

/// Grants every permission WebKit parsed from the fixture manifest.
///
/// # Safety
///
/// `extension_object` and `context` must be live WKWebExtension/
/// WKWebExtensionContext objects on the main thread.
pub(super) unsafe fn grant_requested_permissions(
    extension_object: &AnyObject,
    context: &AnyObject,
) -> Vec<String> {
    // SAFETY: documented WKWebExtension/WKWebExtensionContext APIs. The
    // objects are permission NSString instances.
    unsafe {
        let requested: Option<Retained<AnyObject>> =
            msg_send![extension_object, requestedPermissions];
        let Some(requested) = requested else {
            return Vec::new();
        };
        let permissions = set_objects(&requested);
        for permission in &permissions {
            let _: () = msg_send![
                context,
                setPermissionStatus: GRANTED_EXPLICITLY,
                forPermission: &**permission
            ];
        }
        permissions
            .iter()
            .map(|object| object_description(object))
            .collect()
    }
}

/// Grants every requested host match pattern, including declarative
/// content-script matches, as the milestone-0 fixture requires.
///
/// # Safety
///
/// `extension_object` and `context` must be live WKWebExtension/
/// WKWebExtensionContext objects on the main thread.
pub(super) unsafe fn grant_requested_match_patterns(
    extension_object: &AnyObject,
    context: &AnyObject,
) -> Vec<String> {
    // SAFETY: documented WKWebExtension/WKWebExtensionContext APIs. The
    // objects are WKWebExtensionMatchPattern instances.
    unsafe {
        let requested: Option<Retained<AnyObject>> =
            msg_send![extension_object, allRequestedMatchPatterns];
        let Some(requested) = requested else {
            return Vec::new();
        };
        let patterns = set_objects(&requested);
        let mut strings = Vec::new();
        for pattern in &patterns {
            let _: () = msg_send![
                context,
                setPermissionStatus: GRANTED_EXPLICITLY,
                forMatchPattern: &**pattern
            ];
            let string: Option<Retained<NSString>> = msg_send![&**pattern, string];
            strings.push(string.map_or_else(|| object_description(pattern), |s| s.to_string()));
        }
        strings.sort();
        strings
    }
}
