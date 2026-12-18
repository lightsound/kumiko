//! Checked representations of the dynamically loaded WebKit classes this
//! module uses. These local `extern_class!` declarations resolve through
//! Objective-C runtime class lookup only: they introduce no WebKit linkage
//! and no dependency on objc2-web-kit.

use block2::DynBlock;
use objc2::{
    MainThreadOnly, extern_class, msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool},
};
use objc2_app_kit::NSEventModifierFlags;
use objc2_foundation::{NSError, NSObject, NSString, NSURLRequest, NSURLResponse};

use crate::webview::{class, webkit};

extern_class!(
    /// The dynamically loaded WKDownload class, declared locally so its
    /// runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKDownload"]
    pub(crate) struct Download;
);

impl Download {
    /// The object as a checked download. `ClassType::class()` panics while
    /// the dynamically loaded class is absent, so the dynamic lookup
    /// establishes availability first; a loaded WebKit class never unloads.
    pub(crate) fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKDownload")?;
        object.downcast_ref::<Self>()
    }
}

extern_class!(
    /// The dynamically loaded CLLocationManager class, declared locally so
    /// its runtime class lookup introduces no CoreLocation linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "CLLocationManager"]
    pub(crate) struct LocationManager;
);

extern_class!(
    /// The dynamically loaded CLLocation class, declared locally so its
    /// runtime class lookup introduces no CoreLocation linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "CLLocation"]
    pub(crate) struct Location;
);

extern_class!(
    /// The dynamically loaded WKContentRuleList class, declared locally so
    /// its runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKContentRuleList"]
    pub(crate) struct ContentRuleList;
);

extern_class!(
    /// The dynamically loaded WKContentRuleListStore class, declared locally
    /// so its runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKContentRuleListStore"]
    pub(crate) struct ContentRuleListStore;
);

impl ContentRuleListStore {
    /// WebKit's default store, `None` while WebKit itself is unavailable or
    /// the store API answers nil.
    pub(crate) fn default_store() -> Option<Retained<Self>> {
        if !webkit() {
            return None;
        }
        let cls = class(c"WKContentRuleListStore")?;
        // SAFETY: WebKit's documented +[WKContentRuleListStore defaultStore]
        // API (macOS 10.13+), used on the main thread.
        unsafe { msg_send![cls, defaultStore] }
    }

    /// The documented `lookUpContentRuleListForIdentifier:completionHandler:`
    /// lookup. A miss has no object and falls through to compilation.
    pub(crate) fn lookup_list(
        &self,
        identifier: &NSString,
        completion: &DynBlock<dyn Fn(*mut ContentRuleList, *mut NSError)>,
    ) {
        // SAFETY: `self` is a checked WKContentRuleListStore, this is its
        // documented lookup API (macOS 10.13+), and it is invoked on the
        // main thread with a copied completion block.
        let _: () = unsafe {
            msg_send![
                self,
                lookUpContentRuleListForIdentifier: identifier,
                completionHandler: completion
            ]
        };
    }

    /// The documented
    /// `compileContentRuleListForIdentifier:encodedContentRuleList:completionHandler:`
    /// compile.
    pub(crate) fn compile_list(
        &self,
        identifier: &NSString,
        encoded: &NSString,
        completion: &DynBlock<dyn Fn(*mut ContentRuleList, *mut NSError)>,
    ) {
        // SAFETY: `self` is a checked WKContentRuleListStore, this is its
        // documented compile API (macOS 10.13+), and it is invoked on the
        // main thread with a copied completion block.
        let _: () = unsafe {
            msg_send![
                self,
                compileContentRuleListForIdentifier: identifier,
                encodedContentRuleList: encoded,
                completionHandler: completion
            ]
        };
    }
}

extern_class!(
    /// The dynamically loaded WKSecurityOrigin class, declared locally so
    /// its runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKSecurityOrigin"]
    pub(crate) struct SecurityOrigin;
);

impl SecurityOrigin {
    /// The object as a checked security origin. `ClassType::class()` panics
    /// while the dynamically loaded class is absent, so the dynamic lookup
    /// establishes availability first; a loaded WebKit class never unloads.
    pub(crate) fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKSecurityOrigin")?;
        object.downcast_ref::<Self>()
    }

    /// The documented `protocol` property, read defensively as nullable.
    pub(crate) fn protocol(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKSecurityOrigin and `protocol` is its
        // documented NSString property.
        unsafe { msg_send![self, protocol] }
    }

    /// The documented `host` property, read defensively as nullable.
    pub(crate) fn host(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKSecurityOrigin and `host` is its
        // documented NSString property.
        unsafe { msg_send![self, host] }
    }

    /// The documented `port` property.
    pub(crate) fn port(&self) -> isize {
        // SAFETY: `self` is a checked WKSecurityOrigin and `port` is its
        // documented NSInteger property.
        unsafe { msg_send![self, port] }
    }
}

extern_class!(
    /// The dynamically loaded WKFrameInfo class, declared locally so its
    /// runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKFrameInfo"]
    pub(crate) struct FrameInfo;
);

impl FrameInfo {
    /// The documented `isMainFrame` property.
    pub(crate) fn is_main_frame(&self) -> bool {
        // SAFETY: `self` is a checked WKFrameInfo and `isMainFrame` is its
        // documented BOOL property.
        let main: Bool = unsafe { msg_send![self, isMainFrame] };
        main.as_bool()
    }

    /// The documented `securityOrigin` property, read defensively as
    /// nullable even though the header says nonnull.
    pub(crate) fn security_origin(&self) -> Option<Retained<SecurityOrigin>> {
        // SAFETY: `self` is a checked WKFrameInfo and `securityOrigin` is its
        // documented WKSecurityOrigin property.
        unsafe { msg_send![self, securityOrigin] }
    }
}

extern_class!(
    /// The dynamically loaded WKScriptMessage class, declared locally so its
    /// runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKScriptMessage"]
    pub(crate) struct ScriptMessage;
);

impl ScriptMessage {
    /// The documented `frameInfo` property, read defensively as nullable.
    pub(crate) fn frame_info(&self) -> Option<Retained<FrameInfo>> {
        // SAFETY: `self` is a checked WKScriptMessage and `frameInfo` is its
        // documented nullable WKFrameInfo property.
        unsafe { msg_send![self, frameInfo] }
    }

    /// The documented `body` property. It is an untyped `id`, so it stays
    /// `AnyObject` here.
    pub(crate) fn body(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKScriptMessage and `body` is its
        // documented property.
        unsafe { msg_send![self, body] }
    }

    /// The documented `webView` property, read defensively as nullable. The
    /// webview itself is not yet typed, so it stays `AnyObject` here.
    pub(crate) fn web_view(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKScriptMessage and `webView` is its
        // documented nullable WKWebView property.
        unsafe { msg_send![self, webView] }
    }
}

extern_class!(
    /// The dynamically loaded WKNavigationAction class, declared locally so
    /// its runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKNavigationAction"]
    pub(crate) struct NavigationAction;
);

impl NavigationAction {
    /// The object as a checked navigation action. Same checked-class
    /// rationale as `Download::cast`.
    pub(crate) fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKNavigationAction")?;
        object.downcast_ref::<Self>()
    }

    /// The documented `targetFrame` property; nil means the action wants a
    /// new window.
    pub(crate) fn target_frame(&self) -> Option<Retained<FrameInfo>> {
        // SAFETY: `self` is a checked WKNavigationAction and `targetFrame`
        // is its documented nullable WKFrameInfo property.
        unsafe { msg_send![self, targetFrame] }
    }

    /// The documented `request` property (nonnull per the header).
    pub(crate) fn request(&self) -> Retained<NSURLRequest> {
        // SAFETY: `self` is a checked WKNavigationAction and `request` is
        // its documented nonnull NSURLRequest property.
        unsafe { msg_send![self, request] }
    }

    /// The documented `sourceFrame` property (nullable).
    pub(crate) fn source_frame(&self) -> Option<Retained<FrameInfo>> {
        // SAFETY: `self` is a checked WKNavigationAction and `sourceFrame`
        // is its documented nullable WKFrameInfo property.
        unsafe { msg_send![self, sourceFrame] }
    }

    /// The documented `navigationType` property.
    pub(crate) fn navigation_type(&self) -> isize {
        // SAFETY: `self` is a checked WKNavigationAction and `navigationType`
        // is its documented WKNavigationType (NSInteger) property.
        unsafe { msg_send![self, navigationType] }
    }

    /// The documented `modifierFlags` property.
    pub(crate) fn modifier_flags(&self) -> NSEventModifierFlags {
        // SAFETY: `self` is a checked WKNavigationAction and `modifierFlags`
        // is its documented NSEventModifierFlags property.
        unsafe { msg_send![self, modifierFlags] }
    }
}

extern_class!(
    /// The dynamically loaded WKNavigationResponse class, declared locally so
    /// its runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKNavigationResponse"]
    pub(crate) struct NavigationResponse;
);

impl NavigationResponse {
    /// The documented `isForMainFrame` property.
    pub(crate) fn is_for_main_frame(&self) -> bool {
        // SAFETY: `self` is a checked WKNavigationResponse and
        // `isForMainFrame` is its documented BOOL property.
        let main: Bool = unsafe { msg_send![self, isForMainFrame] };
        main.as_bool()
    }

    /// The documented `response` property (nonnull per the header).
    pub(crate) fn response(&self) -> Retained<NSURLResponse> {
        // SAFETY: `self` is a checked WKNavigationResponse and `response` is
        // its documented nonnull NSURLResponse property.
        unsafe { msg_send![self, response] }
    }

    /// The documented `canShowMIMEType` property.
    pub(crate) fn can_show_mime_type(&self) -> bool {
        // SAFETY: `self` is a checked WKNavigationResponse and
        // `canShowMIMEType` is its documented BOOL property.
        let shows: Bool = unsafe { msg_send![self, canShowMIMEType] };
        shows.as_bool()
    }
}

extern_class!(
    /// The dynamically loaded WKOpenPanelParameters class, declared locally
    /// so its runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKOpenPanelParameters"]
    pub(crate) struct OpenPanelParameters;
);

impl OpenPanelParameters {
    /// The documented `allowsMultipleSelection` property.
    pub(crate) fn allows_multiple_selection(&self) -> bool {
        // SAFETY: `self` is a checked WKOpenPanelParameters and
        // `allowsMultipleSelection` is its documented BOOL property.
        let multiple: Bool = unsafe { msg_send![self, allowsMultipleSelection] };
        multiple.as_bool()
    }

    /// The documented `allowsDirectories` property.
    pub(crate) fn allows_directories(&self) -> bool {
        // SAFETY: `self` is a checked WKOpenPanelParameters and
        // `allowsDirectories` is its documented BOOL property.
        let folders: Bool = unsafe { msg_send![self, allowsDirectories] };
        folders.as_bool()
    }
}

extern_class!(
    /// The dynamically loaded WKWindowFeatures class, declared locally so
    /// its runtime class lookup introduces no WebKit linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKWindowFeatures"]
    pub(crate) struct WindowFeatures;
);

impl WindowFeatures {
    /// The object as checked window features. Same checked-class rationale
    /// as `Download::cast`.
    pub(crate) fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKWindowFeatures")?;
        object.downcast_ref::<Self>()
    }

    /// The documented `width` property. Deliberately `AnyObject`, not
    /// NSNumber: the defensive downstream type check is product behavior.
    pub(crate) fn width(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `width` is its
        // documented nullable property.
        unsafe { msg_send![self, width] }
    }

    /// The documented `height` property, kept `AnyObject` like `width`.
    pub(crate) fn height(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `height` is its
        // documented nullable property.
        unsafe { msg_send![self, height] }
    }

    /// The documented `x` property, kept `AnyObject` like `width`.
    pub(crate) fn x(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `x` is its
        // documented nullable property.
        unsafe { msg_send![self, x] }
    }

    /// The documented `y` property, kept `AnyObject` like `width`.
    pub(crate) fn y(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `y` is its
        // documented nullable property.
        unsafe { msg_send![self, y] }
    }
}
