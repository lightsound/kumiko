// Native file actions for user-visible downloaded files.
//
// These operations deliberately use only public AppKit APIs. `open` is backed
// by `NSWorkspace.openURL` and `reveal` by
// `NSWorkspace.activateFileViewerSelectingURLs`. Paths are validated before
// crossing into AppKit because a malformed or missing path should fail near
// the invoking action rather than silently doing nothing in Finder.

use std::path::Path;
use std::sync::mpsc;

use dispatch2::DispatchQueue;
use nsh_core::prelude::*;
use objc2::MainThreadMarker;
use objc2_app_kit::NSWorkspace;
use objc2_foundation::{NSArray, NSString, NSURL};

/// Actions on files already downloaded to disk.
#[module]
pub struct Files;

fn validate_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("path is empty".into());
    }
    let file_path = Path::new(path);
    if !file_path.is_absolute() {
        return Err("path must be absolute".into());
    }
    if !file_path.try_exists().map_err(|error| error.to_string())? {
        return Err("file does not exist".into());
    }
    Ok(())
}

fn run_on_main<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: Send + FnOnce() -> Result<T, String> + 'static,
{
    if MainThreadMarker::new().is_some() {
        return work();
    }
    let (sender, receiver) = mpsc::channel();
    DispatchQueue::main().exec_async(move || {
        let _ = sender.send(work());
    });
    receiver
        .recv()
        .map_err(|error| format!("main-thread file action did not complete: {error}"))?
}

fn file_url(path: &str) -> RetainedUrl {
    NSURL::fileURLWithPath(&NSString::from_str(path))
}

// `NSURL::fileURLWithPath` returns a retained object in this binding version.
type RetainedUrl = objc2::rc::Retained<NSURL>;

fn open_on_main(path: String) -> Result<(), String> {
    run_on_main(move || {
        let workspace = NSWorkspace::sharedWorkspace();
        let opened = workspace.openURL(&file_url(&path));
        if opened {
            Ok(())
        } else {
            Err("macOS could not open the file".into())
        }
    })
}

fn reveal_on_main(path: String) -> Result<(), String> {
    run_on_main(move || {
        let workspace = NSWorkspace::sharedWorkspace();
        let urls = NSArray::from_retained_slice(&[file_url(&path)]);
        workspace.activateFileViewerSelectingURLs(&urls);
        Ok(())
    })
}

#[module]
impl Files {
    /// Opens an absolute file path with its default macOS application.
    pub async fn open(path: String) -> Result<(), String> {
        validate_path(&path)?;
        open_on_main(path)
    }

    /// Reveals an absolute file path in Finder.
    pub async fn reveal(path: String) -> Result<(), String> {
        validate_path(&path)?;
        reveal_on_main(path)
    }
}

#[cfg(test)]
mod tests {
    use super::validate_path;

    #[test]
    fn rejects_empty_and_relative_paths() {
        assert!(validate_path("").is_err());
        assert!(validate_path("relative/file.txt").is_err());
    }

    #[test]
    fn rejects_missing_absolute_paths() {
        assert!(validate_path("/definitely/missing/kumiko-file-action-test").is_err());
    }
}
