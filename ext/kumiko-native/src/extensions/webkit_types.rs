//! Checked representations of the dynamically loaded WKWebExtension classes
//! this module uses. These local `extern_class!` declarations resolve through
//! Objective-C runtime class lookup only: they introduce no WebKit linkage
//! and no dependency on objc2-web-kit.

use objc2::{
    MainThreadOnly, extern_class, msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSObject, NSString, NSURL};

use crate::webview::class;

extern_class!(
    /// The dynamically loaded WKWebExtensionMatchPattern class, declared
    /// locally so its runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKWebExtensionMatchPattern"]
    pub(super) struct MatchPattern;
);

extern_class!(
    /// The dynamically loaded WKWebExtension class, declared locally so its
    /// runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKWebExtension"]
    pub(super) struct WebExtension;
);

impl MatchPattern {
    /// The object as a checked match pattern. `ClassType::class()` panics
    /// while the dynamically loaded class is absent, so the dynamic lookup
    /// establishes availability first; a loaded WebKit class never unloads.
    pub(super) fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKWebExtensionMatchPattern")?;
        object.downcast_ref::<Self>()
    }

    /// The documented `string` property, read defensively as nullable to
    /// preserve the existing description-fallback behavior.
    pub(super) fn pattern_string(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKWebExtensionMatchPattern and `string`
        // is its documented NSString property.
        unsafe { msg_send![self, string] }
    }

    /// The shared `allURLsMatchPattern` object WebKit reports for
    /// `<all_urls>`, read defensively as nullable.
    pub(super) fn all_urls() -> Option<Retained<Self>> {
        let match_pattern_class = class(c"WKWebExtensionMatchPattern")?;
        // SAFETY: `match_pattern_class` is the live
        // WKWebExtensionMatchPattern class and `allURLsMatchPattern` is its
        // documented class property.
        unsafe { msg_send![match_pattern_class, allURLsMatchPattern] }
    }

    /// The documented `matchesURL:` query on this checked match pattern.
    pub(super) fn matches_url(&self, url: &NSURL) -> bool {
        // SAFETY: `self` is a checked WKWebExtensionMatchPattern, `url` is a
        // live NSURL and `matchesURL:` is its documented predicate.
        let matches: Bool = unsafe { msg_send![self, matchesURL: url] };
        matches.as_bool()
    }
}

impl WebExtension {
    /// The retained object as a checked extension. `ClassType::class()`
    /// panics while the dynamically loaded class is absent, so the dynamic
    /// lookup establishes availability first; a loaded WebKit class never
    /// unloads.
    pub(super) fn downcast(extension: Retained<AnyObject>) -> Option<Retained<Self>> {
        class(c"WKWebExtension")?;
        extension.downcast::<Self>().ok()
    }

    /// The documented `requestedPermissions` property, read defensively as
    /// nullable.
    pub(super) fn requested_permissions(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebExtension and
        // `requestedPermissions` is its documented NSSet property.
        unsafe { msg_send![self, requestedPermissions] }
    }

    /// The documented `optionalPermissions` property, read defensively as
    /// nullable.
    pub(super) fn optional_permissions(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebExtension and
        // `optionalPermissions` is its documented NSSet property.
        unsafe { msg_send![self, optionalPermissions] }
    }

    /// The documented `allRequestedMatchPatterns` property, read defensively
    /// as nullable.
    pub(super) fn all_requested_match_patterns(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebExtension and
        // `allRequestedMatchPatterns` is its documented NSSet property.
        unsafe { msg_send![self, allRequestedMatchPatterns] }
    }

    /// The documented `optionalPermissionMatchPatterns` property, read
    /// defensively as nullable.
    pub(super) fn optional_permission_match_patterns(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebExtension and
        // `optionalPermissionMatchPatterns` is its documented NSSet property.
        unsafe { msg_send![self, optionalPermissionMatchPatterns] }
    }

    /// The documented `displayName` property, read defensively as nullable.
    pub(super) fn display_name(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKWebExtension and `displayName` is its
        // documented NSString property.
        unsafe { msg_send![self, displayName] }
    }

    /// The documented `displayVersion` property, read defensively as
    /// nullable.
    pub(super) fn display_version(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKWebExtension and `displayVersion` is
        // its documented NSString property.
        unsafe { msg_send![self, displayVersion] }
    }
}
