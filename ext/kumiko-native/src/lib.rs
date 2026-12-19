//! The app's Rust, an nshm of its own (`nsh.json` `"dependencies"`): what
//! `App.tsx` imports from `kumiko-native`. Their TypeScript declarations are
//! generated from these types into `.nsh/types/kumiko-native.d.ts`.

use nsh_core::prelude::*;

#[cfg(target_os = "macos")]
mod ext_package;
#[cfg(target_os = "macos")]
mod extension_store;
#[cfg(target_os = "macos")]
mod extensions;
#[cfg(target_os = "macos")]
mod thumbnails;
#[cfg(target_os = "macos")]
mod vault;
#[cfg(target_os = "macos")]
mod webview;

/// The native components this crate registers on macOS.
#[native_components(macos)]
fn components(components: &nsh_platform_macos::Components) {
    extensions::initialize_from_environment();
    webview::prewarm_later();
    components.register(
        "kumiko/webview",
        std::rc::Rc::new(|cx| Box::new(webview::KumikoWebView::new(cx))),
    );
}

/// What the nshm exports to TSX, imported from `kumiko-native`.
#[native_module("kumiko-native")]
fn native(registry: &mut Registry) {
    #[cfg(target_os = "macos")]
    {
        registry.module::<webview::content_blocking::ContentBlocking>();
        registry.module::<extensions::Extensions>();
        registry.module::<thumbnails::Thumbnails>();
    }
}
