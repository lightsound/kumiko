use objc2::{MainThreadOnly, extern_class, msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSArray, NSObject, NSSet, NSString};

use crate::webview::class;

pub(super) fn object_description(object: &AnyObject) -> String {
    // SAFETY: every NSObject implements description.
    let description: Retained<NSString> = unsafe { msg_send![object, description] };
    description.to_string()
}

extern_class!(
    /// The dynamically loaded WKWebExtensionMatchPattern class, declared
    /// locally so its runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKWebExtensionMatchPattern"]
    struct MatchPattern;
);

impl MatchPattern {
    /// The object as a checked match pattern. `ClassType::class()` panics
    /// while the dynamically loaded class is absent, so the dynamic lookup
    /// establishes availability first; a loaded WebKit class never unloads.
    fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKWebExtensionMatchPattern")?;
        object.downcast_ref::<Self>()
    }

    /// The documented `string` property, read defensively as nullable to
    /// preserve the existing description-fallback behavior.
    fn pattern_string(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKWebExtensionMatchPattern and `string`
        // is its documented NSString property.
        unsafe { msg_send![self, string] }
    }
}

/// A match-pattern object's canonical string, or its description when the
/// string is absent or the object is not a WKWebExtensionMatchPattern.
pub(super) fn match_pattern_string(pattern: &AnyObject) -> String {
    MatchPattern::cast(pattern)
        .and_then(MatchPattern::pattern_string)
        .map_or_else(|| object_description(pattern), |string| string.to_string())
}

/// Reads the elements of an NSArray as retained objects. An object that is
/// not an NSArray reads as empty.
pub(super) fn array_objects(array: &AnyObject) -> Vec<Retained<AnyObject>> {
    array
        .downcast_ref::<NSArray<AnyObject>>()
        .map_or_else(Vec::new, |array| array.to_vec())
}

/// Reads the elements of an NSSet as retained objects. An object that is
/// not an NSSet reads as empty.
pub(super) fn set_objects(set: &AnyObject) -> Vec<Retained<AnyObject>> {
    set.downcast_ref::<NSSet<AnyObject>>()
        .map_or_else(Vec::new, |set| set.to_vec())
}

/// Reads a match-pattern set as its canonical WebKit pattern strings.
pub(super) fn match_pattern_strings(set: &AnyObject) -> Vec<String> {
    let mut strings: Vec<String> = set_objects(set)
        .iter()
        .map(|pattern| match_pattern_string(pattern))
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
