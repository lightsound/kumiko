//! Checked representations of the dynamically loaded WKWebExtension classes
//! this module uses. These local `extern_class!` declarations resolve through
//! Objective-C runtime class lookup only: they introduce no WebKit linkage
//! and no dependency on objc2-web-kit.

use std::ops::Deref;

use objc2::{
    MainThreadOnly, extern_class, msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSDictionary, NSObject, NSSet, NSString, NSURL};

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

extern_class!(
    /// The dynamically loaded WKWebExtensionContext class, declared locally
    /// so its runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKWebExtensionContext"]
    pub(super) struct WebExtensionContext;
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

impl WebExtensionContext {
    /// The documented `+contextForExtension:` factory. The factory object is
    /// retained first and checked-downcast, so a missing, null or wrong-class
    /// result produces `None` instead of being reinterpreted. The returned
    /// wrapper is proof the context is in its not-yet-loaded configuration
    /// phase.
    pub(super) fn for_extension(extension: &WebExtension) -> Option<UnloadedWebExtensionContext> {
        let context_class = class(c"WKWebExtensionContext")?;
        // SAFETY: `context_class` is the live WKWebExtensionContext class,
        // `extension` is a checked WKWebExtension and `contextForExtension:`
        // is the documented factory.
        let context: Option<Retained<AnyObject>> =
            unsafe { msg_send![context_class, contextForExtension: extension] };
        context
            .and_then(|context| context.downcast::<Self>().ok())
            .map(|context| UnloadedWebExtensionContext { context })
    }

    /// The documented `hasAccessToPrivateData` setter.
    pub(super) fn set_has_access_to_private_data(&self, access: bool) {
        // SAFETY: `self` is a checked WKWebExtensionContext and
        // `setHasAccessToPrivateData:` is its documented property setter.
        let _: () = unsafe { msg_send![self, setHasAccessToPrivateData: Bool::new(access)] };
    }

    /// Clears the four granted/denied permission and match-pattern
    /// dictionaries; the properties are NSDictionary-valued. kumiko clears
    /// them before loading in this flow, but WebKit does not restrict them to
    /// the unloaded phase.
    pub(super) fn clear_permission_and_match_pattern_dictionaries(&self) {
        let empty: Retained<NSDictionary<AnyObject, AnyObject>> = NSDictionary::new();
        // SAFETY: `self` is a checked WKWebExtensionContext, `empty` is a
        // live NSDictionary and the four dictionary setters are its
        // documented NSDictionary-valued properties.
        unsafe {
            let _: () = msg_send![self, setGrantedPermissions: &*empty];
            let _: () = msg_send![self, setDeniedPermissions: &*empty];
            let _: () = msg_send![self, setGrantedPermissionMatchPatterns: &*empty];
            let _: () = msg_send![self, setDeniedPermissionMatchPatterns: &*empty];
        }
    }

    /// The documented `setPermissionStatus:forPermission:` call for an
    /// NSString permission value.
    pub(super) fn set_permission_status(&self, status: isize, permission: &NSString) {
        // SAFETY: `self` is a checked WKWebExtensionContext, `permission` is
        // a checked NSString and `setPermissionStatus:forPermission:` is the
        // documented grant/deny call.
        let _: () =
            unsafe { msg_send![self, setPermissionStatus: status, forPermission: permission] };
    }

    /// The documented `setPermissionStatus:forMatchPattern:` call for a
    /// checked match pattern.
    pub(super) fn set_match_pattern_status(&self, status: isize, pattern: &MatchPattern) {
        // SAFETY: `self` is a checked WKWebExtensionContext, `pattern` is a
        // checked WKWebExtensionMatchPattern and
        // `setPermissionStatus:forMatchPattern:` is the documented grant/deny
        // call.
        let _: () =
            unsafe { msg_send![self, setPermissionStatus: status, forMatchPattern: pattern] };
    }

    /// The documented `errors` property, read defensively as nullable.
    pub(super) fn errors(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebExtensionContext and `errors` is
        // its documented NSArray property.
        unsafe { msg_send![self, errors] }
    }

    /// The documented `hasInjectedContentForURL:` query.
    pub(super) fn has_injected_content_for_url(&self, url: &NSURL) -> bool {
        // SAFETY: `self` is a checked WKWebExtensionContext, `url` is a live
        // NSURL and `hasInjectedContentForURL:` is its documented predicate.
        let injected: Bool = unsafe { msg_send![self, hasInjectedContentForURL: url] };
        injected.as_bool()
    }
}

/// A checked WKWebExtensionContext that kumiko has created but not yet
/// loaded. Owning the context in this wrapper is the proof that the pre-load
/// configuration phase applies: the setters WebKit documents as settable
/// only while the context is not loaded exist only here, and `into_context`
/// releases the checked context immediately before it is passed to
/// `loadExtensionContext:`.
pub(super) struct UnloadedWebExtensionContext {
    context: Retained<WebExtensionContext>,
}

impl UnloadedWebExtensionContext {
    /// The documented `uniqueIdentifier` setter; WebKit allows it only while
    /// the context is not loaded, which ownership of this wrapper proves.
    pub(super) fn set_unique_identifier(&self, identifier: &NSString) {
        // SAFETY: `self.context` is a checked WKWebExtensionContext and
        // `setUniqueIdentifier:` is its documented property setter.
        let _: () = unsafe { msg_send![&*self.context, setUniqueIdentifier: identifier] };
    }

    /// The documented `baseURL` setter; WebKit allows it only while the
    /// context is not loaded.
    pub(super) fn set_base_url(&self, base_url: &NSURL) {
        // SAFETY: `self.context` is a checked WKWebExtensionContext and
        // `setBaseURL:` is its documented property setter.
        let _: () = unsafe { msg_send![&*self.context, setBaseURL: base_url] };
    }

    /// The documented `unsupportedAPIs` setter; WebKit allows it only while
    /// the context is not loaded.
    pub(super) fn set_unsupported_apis(&self, apis: &NSSet<NSString>) {
        // SAFETY: `self.context` is a checked WKWebExtensionContext and
        // `setUnsupportedAPIs:` is its documented NSSet-valued property.
        let _: () = unsafe { msg_send![&*self.context, setUnsupportedAPIs: apis] };
    }

    /// Consumes the unloaded-phase proof and returns the checked context for
    /// `loadExtensionContext:`.
    pub(super) fn into_context(self) -> Retained<WebExtensionContext> {
        self.context
    }
}

impl Deref for UnloadedWebExtensionContext {
    type Target = WebExtensionContext;

    /// Shared access to operations valid on any context state. The pre-load
    /// setters live on this wrapper, not on `WebExtensionContext`, so this
    /// reference cannot reach them.
    fn deref(&self) -> &Self::Target {
        &self.context
    }
}
