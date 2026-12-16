use std::path::PathBuf;

use super::{TEST_STATE_DIR_ENV, nsh_json};

fn kumiko_app_id() -> String {
    nsh_json()
        .and_then(|manifest| manifest.get("id")?.as_str().map(str::to_owned))
        .unwrap_or_else(|| "com.example.kumiko".to_owned())
}

fn command_line_data_dir() -> Option<PathBuf> {
    let mut args = std::env::args_os();
    while let Some(arg) = args.next() {
        if arg == "--data-dir" {
            return args.next().map(PathBuf::from);
        }
        if let Some(value) = arg.to_str().and_then(|arg| arg.strip_prefix("--data-dir=")) {
            return Some(PathBuf::from(value));
        }
    }
    None
}

/// The production data root at component-registration time. `nsh_core::data_dir`
/// is engine-context dependent and is not entered yet when native components
/// are registered (NSH registers them while constructing `AppView`, before an
/// engine context exists). This reproduces the runner's documented resolution
/// exactly: an explicit `--data-dir` (how `nsh test` isolates each app), then
/// nsh.json `"dataDir"`, then `<support_dir>/<app id>`. In normal engine
/// contexts `nsh_core::data_dir` still wins if it is already available.
fn default_app_data_dir() -> Result<PathBuf, String> {
    if let Some(dir) = nsh_core::data_dir() {
        return Ok(dir);
    }
    if let Some(dir) = command_line_data_dir() {
        if dir.is_absolute() {
            return Ok(dir);
        }
        return Err("--data-dir is not an absolute path".to_owned());
    }
    if let Some(template) =
        nsh_json().and_then(|manifest| manifest.get("dataDir")?.as_str().map(str::to_owned))
        && let Some(dir) = nsh_engine::resolve_data_dir(&template)
    {
        return Ok(dir);
    }
    nsh_engine::support_dir()
        .map(|root| root.join(kumiko_app_id()))
        .ok_or_else(|| "the application data directory is unavailable".to_owned())
}

pub(super) fn extension_store_root(fixture_mode: bool) -> Result<PathBuf, String> {
    if fixture_mode {
        if let Ok(dir) = std::env::var(TEST_STATE_DIR_ENV) {
            let dir = PathBuf::from(dir);
            if !dir.is_absolute() {
                return Err(format!("{TEST_STATE_DIR_ENV} must be an absolute path"));
            }
            return Ok(dir.join("Extensions"));
        }
        return Ok(default_app_data_dir()?
            .join("TestExtensions")
            .join("Extensions"));
    }
    Ok(default_app_data_dir()?.join("Extensions"))
}
