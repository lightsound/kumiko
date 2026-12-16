use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::NSString;

pub(super) fn object_description(object: &AnyObject) -> String {
    // SAFETY: every NSObject implements description.
    let description: Retained<NSString> = unsafe { msg_send![object, description] };
    description.to_string()
}

/// Reads the objects of an NSArray as retained objects.
///
/// # Safety
///
/// `array` must be a live NSArray on the main thread.
pub(super) unsafe fn array_objects(array: &AnyObject) -> Vec<Retained<AnyObject>> {
    // SAFETY: documented NSArray count/objectAtIndex: messages.
    unsafe {
        let count: usize = msg_send![array, count];
        (0..count)
            .filter_map(|index| msg_send![array, objectAtIndex: index])
            .collect()
    }
}

/// Reads the objects of an NSSet as retained objects.
///
/// # Safety
///
/// `set` must be a live NSSet on the main thread.
pub(super) unsafe fn set_objects(set: &AnyObject) -> Vec<Retained<AnyObject>> {
    // SAFETY: documented NSSet allObjects.
    let array: Option<Retained<AnyObject>> = unsafe { msg_send![set, allObjects] };
    array
        .as_deref()
        .map_or_else(Vec::new, |array| unsafe { array_objects(array) })
}

/// Reads a match-pattern set as its canonical WebKit pattern strings.
///
/// # Safety
///
/// `set` must be a live NSSet of WKWebExtensionMatchPattern objects on the
/// main thread.
pub(super) unsafe fn match_pattern_strings(set: &AnyObject) -> Vec<String> {
    // SAFETY: the caller guarantees the object set and thread.
    unsafe {
        let mut strings: Vec<String> = set_objects(set)
            .iter()
            .map(|pattern| {
                let string: Option<Retained<NSString>> = msg_send![&**pattern, string];
                string.map_or_else(|| object_description(pattern), |s| s.to_string())
            })
            .collect();
        strings.sort();
        strings.dedup();
        strings
    }
}

/// Reads a permission set as strings.
///
/// # Safety
///
/// `set` must be a live NSSet of permission strings on the main thread.
pub(super) unsafe fn permission_strings(set: &AnyObject) -> Vec<String> {
    // SAFETY: the caller guarantees the object set and thread.
    unsafe {
        let mut strings: Vec<String> = set_objects(set)
            .iter()
            .map(|permission| object_description(permission))
            .collect();
        strings.sort();
        strings.dedup();
        strings
    }
}
