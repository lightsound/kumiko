use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSArray, NSSet, NSString};

pub(super) fn object_description(object: &AnyObject) -> String {
    // SAFETY: every NSObject implements description.
    let description: Retained<NSString> = unsafe { msg_send![object, description] };
    description.to_string()
}

/// Reads the objects of an NSArray as retained objects. A wrong object
/// class is outside the callers' contract and reads as empty.
pub(super) fn array_objects(array: &AnyObject) -> Vec<Retained<AnyObject>> {
    array
        .downcast_ref::<NSArray<AnyObject>>()
        .map_or_else(Vec::new, |array| array.to_vec())
}

/// Reads the objects of an NSSet as retained objects. A wrong object class
/// is outside the callers' contract and reads as empty.
pub(super) fn set_objects(set: &AnyObject) -> Vec<Retained<AnyObject>> {
    set.downcast_ref::<NSSet<AnyObject>>()
        .map_or_else(Vec::new, |set| set.to_vec())
}

/// Reads a match-pattern set as its canonical WebKit pattern strings.
///
/// # Safety
///
/// `set` must be a live NSSet of WKWebExtensionMatchPattern objects on the
/// main thread.
pub(super) unsafe fn match_pattern_strings(set: &AnyObject) -> Vec<String> {
    let mut strings: Vec<String> = set_objects(set)
        .iter()
        .map(|pattern| {
            // SAFETY: `pattern` is a live WKWebExtensionMatchPattern per the
            // caller contract; `string` is its documented nullable property.
            let string: Option<Retained<NSString>> = unsafe { msg_send![&**pattern, string] };
            string.map_or_else(|| object_description(pattern), |s| s.to_string())
        })
        .collect();
    strings.sort();
    strings.dedup();
    strings
}

/// Reads a permission set as strings.
pub(super) fn permission_strings(set: &AnyObject) -> Vec<String> {
    let mut strings: Vec<String> = set_objects(set)
        .iter()
        .map(|permission| object_description(permission))
        .collect();
    strings.sort();
    strings.dedup();
    strings
}
