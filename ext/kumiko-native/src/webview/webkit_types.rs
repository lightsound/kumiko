//! Checked representations of the WebKit and CoreLocation classes this
//! module uses. The leaf WebKit classes come from `objc2-web-kit`; the
//! crate-local extension traits below preserve kumiko's deliberate defensive
//! reads where WebKit's closed-source binary is not trusted to honor every
//! header nullability or object-type contract. CoreLocation remains
//! dynamically loaded, while the content rule list types remain local mirrors
//! pending their own migration slices. Where a crate-local accessor has the
//! same Rust name as a generated inherent accessor, use sites invoke the
//! trait explicitly: method syntax would otherwise resolve to the generated
//! header-contract accessor and bypass kumiko's chosen boundary.

use block2::DynBlock;
use objc2::{MainThreadOnly, extern_class, msg_send, rc::Retained, runtime::AnyObject};
use objc2_app_kit::NSEventModifierFlags;
use objc2_foundation::{NSError, NSObject, NSString, NSURLRequest, NSURLResponse};
pub(crate) use objc2_web_kit::{
    WKDownload, WKFrameInfo, WKNavigationAction, WKNavigationResponse, WKOpenPanelParameters,
    WKScriptMessage, WKSecurityOrigin, WKWindowFeatures,
};

use crate::webview::{class, webkit};

/// Checked-cast support for the generated `WKDownload` type.
pub(crate) trait WKDownloadExt {
    /// The object as a checked download. `ClassType::class()` panics while
    /// the class is absent, so the dynamic lookup establishes availability
    /// first; a loaded WebKit class never unloads.
    fn cast(object: &AnyObject) -> Option<&Self>;
}

impl WKDownloadExt for WKDownload {
    fn cast(object: &AnyObject) -> Option<&Self> {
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
    /// The WKContentRuleList class, still a local runtime-class mirror
    /// pending its own migration slice.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WKContentRuleList"]
    pub(crate) struct ContentRuleList;
);

extern_class!(
    /// The WKContentRuleListStore class, still a local runtime-class mirror
    /// pending its own migration slice.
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

/// kumiko's checked-cast and defensive accessors for `WKSecurityOrigin`.
pub(crate) trait WKSecurityOriginExt {
    /// The object as a checked security origin. Same checked-class rationale
    /// as `WKDownloadExt::cast`.
    fn cast(object: &AnyObject) -> Option<&Self>;

    /// The documented `protocol` property, read defensively as nullable.
    fn protocol(&self) -> Option<Retained<NSString>>;

    /// The documented `host` property, read defensively as nullable.
    fn host(&self) -> Option<Retained<NSString>>;

    /// The documented `port` property.
    fn port(&self) -> isize;
}

impl WKSecurityOriginExt for WKSecurityOrigin {
    fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKSecurityOrigin")?;
        object.downcast_ref::<Self>()
    }

    fn protocol(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKSecurityOrigin and `protocol` is its
        // documented NSString property. The header models it as nonnull, but
        // kumiko deliberately preserves a nil read as a defensive product
        // boundary rather than trusting the closed-source implementation.
        unsafe { msg_send![self, protocol] }
    }

    fn host(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKSecurityOrigin and `host` is its
        // documented NSString property. As with `protocol`, the defensive
        // nullable read is intentional product behavior.
        unsafe { msg_send![self, host] }
    }

    fn port(&self) -> isize {
        // SAFETY: `self` is a checked WKSecurityOrigin, `port` is its
        // documented NSInteger property, and kumiko uses it only on the main
        // thread.
        unsafe { WKSecurityOrigin::port(self) }
    }
}

/// kumiko's accessors for `WKFrameInfo`.
pub(crate) trait WKFrameInfoExt {
    /// The documented `isMainFrame` property.
    fn is_main_frame(&self) -> bool;

    /// The documented `securityOrigin` property, read defensively as
    /// nullable even though the header says nonnull.
    fn security_origin(&self) -> Option<Retained<WKSecurityOrigin>>;
}

impl WKFrameInfoExt for WKFrameInfo {
    fn is_main_frame(&self) -> bool {
        // SAFETY: `self` is a checked WKFrameInfo, `isMainFrame` is its
        // documented BOOL property, and kumiko uses it only on the main
        // thread.
        unsafe { self.isMainFrame() }
    }

    fn security_origin(&self) -> Option<Retained<WKSecurityOrigin>> {
        // SAFETY: `self` is a checked WKFrameInfo and `securityOrigin` is its
        // documented WKSecurityOrigin property. The header models it as
        // nonnull, but the nullable read is deliberate defense against the
        // closed-source implementation violating that contract.
        unsafe { msg_send![self, securityOrigin] }
    }
}

/// kumiko's defensive accessors for `WKScriptMessage`.
pub(crate) trait WKScriptMessageExt {
    /// The documented `frameInfo` property, read defensively as nullable.
    fn frame_info(&self) -> Option<Retained<WKFrameInfo>>;

    /// The documented `body` property. It is an untyped `id`, so it stays
    /// `AnyObject` here.
    fn body(&self) -> Option<Retained<AnyObject>>;

    /// The documented `webView` property, read defensively as nullable. The
    /// webview itself is not yet typed, so it stays `AnyObject` here.
    fn web_view(&self) -> Option<Retained<AnyObject>>;
}

impl WKScriptMessageExt for WKScriptMessage {
    fn frame_info(&self) -> Option<Retained<WKFrameInfo>> {
        // SAFETY: `self` is a checked WKScriptMessage and `frameInfo` is its
        // documented WKFrameInfo property. The generated header binding models
        // it as nonnull, while kumiko deliberately retains the nullable read.
        unsafe { msg_send![self, frameInfo] }
    }

    fn body(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKScriptMessage and `body` is its
        // documented untyped `id` property. It deliberately remains untyped
        // and nullable here.
        unsafe { msg_send![self, body] }
    }

    fn web_view(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKScriptMessage and `webView` is its
        // documented nullable WKWebView property. The webview type is a later
        // migration slice, so the object deliberately stays untyped here.
        unsafe { msg_send![self, webView] }
    }
}

/// kumiko's checked-cast and accessors for `WKNavigationAction`.
pub(crate) trait WKNavigationActionExt {
    /// The object as a checked navigation action. Same checked-class
    /// rationale as `WKDownloadExt::cast`.
    fn cast(object: &AnyObject) -> Option<&Self>;

    /// The documented `targetFrame` property; nil means the action wants a
    /// new window.
    fn target_frame(&self) -> Option<Retained<WKFrameInfo>>;

    /// The documented `request` property (nonnull per the header).
    fn request(&self) -> Retained<NSURLRequest>;

    /// The documented `sourceFrame` property (nullable).
    fn source_frame(&self) -> Option<Retained<WKFrameInfo>>;

    /// The documented `navigationType` property as its NSInteger value.
    fn navigation_type(&self) -> isize;

    /// The documented `modifierFlags` property.
    fn modifier_flags(&self) -> NSEventModifierFlags;
}

impl WKNavigationActionExt for WKNavigationAction {
    fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKNavigationAction")?;
        object.downcast_ref::<Self>()
    }

    fn target_frame(&self) -> Option<Retained<WKFrameInfo>> {
        // SAFETY: `self` is a checked WKNavigationAction, `targetFrame` is its
        // documented nullable WKFrameInfo property, and kumiko uses it only on
        // the main thread.
        unsafe { self.targetFrame() }
    }

    fn request(&self) -> Retained<NSURLRequest> {
        // SAFETY: `self` is a checked WKNavigationAction, `request` is its
        // documented nonnull NSURLRequest property, and kumiko uses it only on
        // the main thread.
        unsafe { WKNavigationAction::request(self) }
    }

    fn source_frame(&self) -> Option<Retained<WKFrameInfo>> {
        // SAFETY: `self` is a checked WKNavigationAction, `sourceFrame` is its
        // documented nullable WKFrameInfo property, and kumiko uses it only on
        // the main thread.
        unsafe { self.sourceFrame() }
    }

    fn navigation_type(&self) -> isize {
        // SAFETY: `self` is a checked WKNavigationAction, `navigationType` is
        // its documented WKNavigationType (NSInteger) property, and kumiko
        // uses it only on the main thread.
        unsafe { self.navigationType() }.0
    }

    fn modifier_flags(&self) -> NSEventModifierFlags {
        // SAFETY: `self` is a checked WKNavigationAction, `modifierFlags` is
        // its documented NSEventModifierFlags property, and kumiko uses it
        // only on the main thread.
        unsafe { self.modifierFlags() }
    }
}

/// kumiko's accessors for `WKNavigationResponse`.
pub(crate) trait WKNavigationResponseExt {
    /// The documented `isForMainFrame` property.
    fn is_for_main_frame(&self) -> bool;

    /// The documented `response` property (nonnull per the header).
    fn response(&self) -> Retained<NSURLResponse>;

    /// The documented `canShowMIMEType` property.
    fn can_show_mime_type(&self) -> bool;
}

impl WKNavigationResponseExt for WKNavigationResponse {
    fn is_for_main_frame(&self) -> bool {
        // SAFETY: `self` is a checked WKNavigationResponse, `isForMainFrame`
        // is its documented BOOL property, and kumiko uses it only on the main
        // thread.
        unsafe { self.isForMainFrame() }
    }

    fn response(&self) -> Retained<NSURLResponse> {
        // SAFETY: `self` is a checked WKNavigationResponse, `response` is its
        // documented nonnull NSURLResponse property, and kumiko uses it only
        // on the main thread.
        unsafe { WKNavigationResponse::response(self) }
    }

    fn can_show_mime_type(&self) -> bool {
        // SAFETY: `self` is a checked WKNavigationResponse,
        // `canShowMIMEType` is its documented BOOL property, and kumiko uses
        // it only on the main thread.
        unsafe { self.canShowMIMEType() }
    }
}

/// kumiko's accessors for `WKOpenPanelParameters`.
pub(crate) trait WKOpenPanelParametersExt {
    /// The documented `allowsMultipleSelection` property.
    fn allows_multiple_selection(&self) -> bool;

    /// The documented `allowsDirectories` property.
    fn allows_directories(&self) -> bool;
}

impl WKOpenPanelParametersExt for WKOpenPanelParameters {
    fn allows_multiple_selection(&self) -> bool {
        // SAFETY: `self` is a checked WKOpenPanelParameters,
        // `allowsMultipleSelection` is its documented BOOL property, and
        // kumiko uses it only on the main thread.
        unsafe { self.allowsMultipleSelection() }
    }

    fn allows_directories(&self) -> bool {
        // SAFETY: `self` is a checked WKOpenPanelParameters,
        // `allowsDirectories` is its documented BOOL property, and kumiko
        // uses it only on the main thread.
        unsafe { self.allowsDirectories() }
    }
}

/// kumiko's checked-cast and deliberately untyped accessors for
/// `WKWindowFeatures`.
pub(crate) trait WKWindowFeaturesExt {
    /// The object as checked window features. Same checked-class rationale
    /// as `WKDownloadExt::cast`.
    fn cast(object: &AnyObject) -> Option<&Self>;

    /// The documented `width` property. Deliberately `AnyObject`, not
    /// NSNumber: the defensive downstream type check is product behavior.
    fn width(&self) -> Option<Retained<AnyObject>>;

    /// The documented `height` property, kept `AnyObject` like `width`.
    fn height(&self) -> Option<Retained<AnyObject>>;

    /// The documented `x` property, kept `AnyObject` like `width`.
    fn x(&self) -> Option<Retained<AnyObject>>;

    /// The documented `y` property, kept `AnyObject` like `width`.
    fn y(&self) -> Option<Retained<AnyObject>>;
}

impl WKWindowFeaturesExt for WKWindowFeatures {
    fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKWindowFeatures")?;
        object.downcast_ref::<Self>()
    }

    fn width(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `width` is its
        // documented nullable property. The object deliberately stays untyped
        // so the downstream finite-NSNumber check remains the type boundary.
        unsafe { msg_send![self, width] }
    }

    fn height(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `height` is its
        // documented nullable property, with the same deliberate untyped
        // boundary as `width`.
        unsafe { msg_send![self, height] }
    }

    fn x(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `x` is its
        // documented nullable property, with the same deliberate untyped
        // boundary as `width`.
        unsafe { msg_send![self, x] }
    }

    fn y(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `y` is its
        // documented nullable property, with the same deliberate untyped
        // boundary as `width`.
        unsafe { msg_send![self, y] }
    }
}
