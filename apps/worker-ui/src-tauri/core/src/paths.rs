//! App data layout (native worker app, Task 4; KONX wallet migration, Task 5).
//!
//! Everything the desktop app persists lives under a single `KONX` folder:
//! `%APPDATA%/KONX` on Windows and `~/Library/Application Support/KONX` on
//! macOS.
//!
//! ```text
//! <data dir>/
//!   policy.json          contributor policy (Task 5 writes it)
//!   device-key.json      Ed25519 keypair (written by the sidecar on enroll)
//!   model-cache/         content-addressed GGUF cache (Task 2)
//!   logs/                per-launch sidecar stdout/stderr captures
//! ```
//!
//! Installs that predate the rebrand kept the same files under `EasyAI`. On
//! first launch [`resolve_data_dir`] copies the three session files into the
//! KONX folder — never the other way around — and falls back to the legacy
//! folder for that launch if the copy fails.
//!
//! `APPDATA` is read from the environment (not hard-coded to `C:/Users/...`)
//! so tests and non-standard profiles work; `USERPROFILE` is the documented
//! Windows fallback. macOS uses `HOME` because `APPDATA`/`USERPROFILE` are not
//! set there.

use crate::policy::{Policy, PolicyError};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Directory name under `%APPDATA%`.
pub const DATA_DIR_NAME: &str = "KONX";
/// Pre-rebrand directory name. Migration normally only reads it; legacy
/// fallback mode runs there and may write session files (for example
/// `refresh-token` rotation).
pub const LEGACY_DATA_DIR_NAME: &str = "EasyAI";
pub const POLICY_FILE_NAME: &str = "policy.json";
pub const DEVICE_KEY_FILE_NAME: &str = "device-key.json";
/// Rotating device session written by the sidecar (`apps/worker/src/session.ts`).
pub const REFRESH_TOKEN_FILE_NAME: &str = "refresh-token";
pub const MODEL_CACHE_DIR_NAME: &str = "model-cache";
pub const LOGS_DIR_NAME: &str = "logs";

/// `%APPDATA%/KONX` on Windows, `~/Library/Application Support/KONX` on
/// macOS; the Windows fallback is `%USERPROFILE%/AppData/Roaming/KONX`.
#[must_use]
pub fn data_dir() -> PathBuf {
    data_dir_from(|name| env::var_os(name))
}

/// Testable form of [`data_dir`] with an injected environment reader.
#[must_use]
pub fn data_dir_from(read: impl FnMut(&str) -> Option<OsString>) -> PathBuf {
    app_dir_from(read, DATA_DIR_NAME)
}

/// `%APPDATA%/EasyAI` (or the macOS equivalent): the pre-rebrand wallet
/// location. Migration only reads it, but legacy fallback mode uses this
/// folder directly and may write session files (for example `refresh-token`
/// rotation) until a later launch copies the session to KONX.
#[must_use]
pub fn legacy_data_dir() -> PathBuf {
    legacy_data_dir_from(|name| env::var_os(name))
}

/// Testable form of [`legacy_data_dir`] with an injected environment reader.
#[must_use]
pub fn legacy_data_dir_from(read: impl FnMut(&str) -> Option<OsString>) -> PathBuf {
    app_dir_from(read, LEGACY_DATA_DIR_NAME)
}

fn app_dir_from(mut read: impl FnMut(&str) -> Option<OsString>, name: &str) -> PathBuf {
    #[cfg(target_os = "macos")]
    if let Some(home) = read("HOME").filter(|value| !value.is_empty()) {
        return PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join(name);
    }
    if let Some(app_data) = read("APPDATA").filter(|value| !value.is_empty()) {
        return PathBuf::from(app_data).join(name);
    }
    if let Some(profile) = read("USERPROFILE").filter(|value| !value.is_empty()) {
        return PathBuf::from(profile)
            .join("AppData")
            .join("Roaming")
            .join(name);
    }
    PathBuf::from(name)
}

#[must_use]
pub fn policy_path(data_dir: &Path) -> PathBuf {
    data_dir.join(POLICY_FILE_NAME)
}

#[must_use]
pub fn device_key_path(data_dir: &Path) -> PathBuf {
    data_dir.join(DEVICE_KEY_FILE_NAME)
}

#[must_use]
pub fn refresh_token_path(data_dir: &Path) -> PathBuf {
    data_dir.join(REFRESH_TOKEN_FILE_NAME)
}

#[must_use]
pub fn model_cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(MODEL_CACHE_DIR_NAME)
}

#[must_use]
pub fn logs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(LOGS_DIR_NAME)
}

/// Removes the two device credentials (`refresh-token` and `device-key.json`)
/// after a confirmed server-side revocation. `policy.json`, logs, and the model
/// cache are deliberately untouched: revoke ends the enrollment, not the
/// operator's settings or downloaded weights. Missing files are not an error,
/// so a repeated revoke is safe.
pub fn wipe_credentials(data_dir: &Path) -> io::Result<()> {
    let mut first_error = None;
    for path in [refresh_token_path(data_dir), device_key_path(data_dir)] {
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                if first_error.is_none() {
                    first_error = Some(io::Error::new(
                        error.kind(),
                        format!("cannot remove {}: {error}", path.display()),
                    ));
                }
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// Creates the data dir plus `model-cache/` and `logs/`. Idempotent.
pub fn ensure_layout(data_dir: &Path) -> io::Result<()> {
    fs::create_dir_all(data_dir)?;
    fs::create_dir_all(model_cache_dir(data_dir))?;
    fs::create_dir_all(logs_dir(data_dir))?;
    Ok(())
}

/// Session files copied from the legacy EasyAI folder on first KONX launch.
const MIGRATED_SESSION_FILES: [&str; 3] = [
    DEVICE_KEY_FILE_NAME,
    REFRESH_TOKEN_FILE_NAME,
    POLICY_FILE_NAME,
];

/// Copies a missing KONX session from the legacy EasyAI data directory.
///
/// Only the three session files are considered, and only when the target file
/// is missing and the legacy file exists, so a KONX installation is never
/// overwritten. The copy is all-or-nothing for files this call created: if any
/// copy fails, the files written so far (plus any partial file from the failed
/// copy) are removed, and the target directory is removed only when this call
/// created it and it is empty. A pre-existing KONX file or directory is never
/// deleted. The legacy folder is a read-only source: nothing there is deleted
/// or modified. Returns the copied filenames on success.
pub fn migrate_legacy_session(legacy: &Path, target: &Path) -> io::Result<Vec<&'static str>> {
    let target_existed = target.exists();
    if let Err(error) = fs::create_dir_all(target) {
        // `remove_dir` is a no-op unless the directory exists and is empty.
        if !target_existed {
            let _ = fs::remove_dir(target);
        }
        return Err(error);
    }

    let mut copied = Vec::new();
    let mut failure: Option<(PathBuf, PathBuf, io::Error)> = None;
    for name in MIGRATED_SESSION_FILES {
        let source = legacy.join(name);
        let destination = target.join(name);
        // `exists` covers both files and unexpected directories: never touch a
        // path that already exists on the KONX side.
        if destination.exists() || !source.exists() {
            continue;
        }
        match fs::copy(&source, &destination) {
            Ok(_) => copied.push(name),
            Err(error) => {
                // `fs::copy` can create a partial destination before failing.
                // It did not exist before this copy, so this call owns it.
                if destination.exists() {
                    let _ = fs::remove_file(&destination);
                }
                failure = Some((source, destination, error));
                break;
            }
        }
    }

    if let Some((source, destination, error)) = failure {
        for name in copied {
            // Only files this call created are in `copied`.
            let _ = fs::remove_file(target.join(name));
        }
        if !target_existed {
            // Removes the directory only when no pre-existing or concurrent
            // content is left behind (`remove_dir` requires an empty dir).
            let _ = fs::remove_dir(target);
        }
        return Err(io::Error::new(
            error.kind(),
            format!(
                "cannot copy {} to {}: {error}",
                source.display(),
                destination.display()
            ),
        ));
    }
    Ok(copied)
}

/// Result of picking the data directory for this launch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataDirResolution {
    /// Directory every command and the sidecar must use for this launch.
    pub path: PathBuf,
    /// `true` when the KONX folder was unusable and the legacy folder is
    /// serving the session instead.
    pub legacy_fallback: bool,
    /// Safety-critical operator message; shown until the copy can succeed.
    pub warning: Option<String>,
}

/// Resolves the KONX data directory, migrating an EasyAI session if needed.
#[must_use]
pub fn resolve_data_dir() -> DataDirResolution {
    resolve_data_dir_from(data_dir(), legacy_data_dir())
}

/// Testable form of [`resolve_data_dir`].
///
/// An existing KONX `device-key.json` or `refresh-token` means the KONX
/// install is already enrolled and no copy is attempted. Otherwise the legacy
/// session is copied in. If the copy fails, this launch uses the legacy folder
/// so the operator's wallet keeps working. Fallback mode runs directly on the
/// EasyAI folder and may write session files there (for example refresh-token
/// rotation), so EasyAI must not be uninstalled until a later launch migrates
/// successfully.
#[must_use]
pub fn resolve_data_dir_from(target: PathBuf, legacy: PathBuf) -> DataDirResolution {
    if target.join(DEVICE_KEY_FILE_NAME).exists() || target.join(REFRESH_TOKEN_FILE_NAME).exists() {
        return DataDirResolution {
            path: target,
            legacy_fallback: false,
            warning: None,
        };
    }
    match migrate_legacy_session(&legacy, &target) {
        Ok(_) => DataDirResolution {
            path: target,
            legacy_fallback: false,
            warning: None,
        },
        Err(error) => DataDirResolution {
            path: legacy.clone(),
            legacy_fallback: true,
            warning: Some(format!(
                "KONX could not copy the EasyAI wallet from {} ({error}). The existing wallet in the EasyAI folder is still in use, so do not uninstall EasyAI Worker until the copy succeeds. Close EasyAI Worker and restart KONX to retry.",
                legacy.display()
            )),
        },
    }
}

/// Reads `policy.json`. `Ok(None)` means the file does not exist yet (first
/// run); the core treats that as "no operator policy" and allows enrollment.
pub fn read_policy(data_dir: &Path) -> Result<Option<Policy>, PolicyError> {
    let path = policy_path(data_dir);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(PolicyError::new(format!(
                "cannot read {}: {error}",
                path.display()
            )))
        }
    };
    serde_json::from_str(&raw).map(Some).map_err(|error| {
        PolicyError::new(format!(
            "{} is not valid policy JSON: {error}",
            path.display()
        ))
    })
}

/// Validates then atomically replaces `policy.json` (temp file in the same
/// directory + rename). Creates the data layout first so the first save works
/// on a fresh install.
pub fn write_policy(data_dir: &Path, policy: &Policy) -> Result<PathBuf, PolicyError> {
    if let Some(hours) = &policy.active_hours {
        hours.compile()?;
    }
    ensure_layout(data_dir)
        .map_err(|error| PolicyError::new(format!("cannot create data dir: {error}")))?;

    let path = policy_path(data_dir);
    let temp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    let serialized = serde_json::to_vec_pretty(policy)
        .map_err(|error| PolicyError::new(format!("cannot serialize policy: {error}")))?;
    fs::write(&temp, serialized)
        .map_err(|error| PolicyError::new(format!("cannot write {}: {error}", temp.display())))?;
    // Windows `rename` refuses to replace an existing file; the fallback is
    // still safe because the temp file is complete before the old one goes.
    if let Err(first) = fs::rename(&temp, &path) {
        if path.exists() {
            fs::remove_file(&path).map_err(|error| {
                PolicyError::new(format!("cannot replace {}: {error}", path.display()))
            })?;
            fs::rename(&temp, &path).map_err(|error| {
                PolicyError::new(format!("cannot replace {}: {error}", path.display()))
            })?;
        } else {
            return Err(PolicyError::new(format!(
                "cannot write {}: {first}",
                path.display()
            )));
        }
    }
    Ok(path)
}

/// Per-launch log path. Millisecond timestamp keeps concurrent test launches
/// distinct; the attempt counter keeps crash-loop logs separate.
#[must_use]
pub fn log_path(data_dir: &Path, attempt: u32) -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    logs_dir(data_dir).join(format!("sidecar-{stamp}-{attempt}.log"))
}

/// Hard cap for a diagnostics log tail (the UI asks for 64 KiB).
pub const LOG_TAIL_MAX_BYTES: usize = 1024 * 1024;

/// Reads the last `max_bytes` of a sidecar log for diagnostics export.
///
/// Security boundary: this command is reachable from the webview, so the
/// requested path must resolve to a file directly inside `<data_dir>/logs`.
/// Canonicalizing both sides rejects `..`, absolute paths elsewhere, and
/// symlinks that escape the folder. The read is capped at
/// [`LOG_TAIL_MAX_BYTES`] regardless of what the caller asks for.
pub fn read_log_tail(data_dir: &Path, requested: &Path, max_bytes: usize) -> io::Result<String> {
    let logs = logs_dir(data_dir).canonicalize()?;
    let file = requested.canonicalize()?;
    if file.parent() != Some(logs.as_path()) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "log file must be inside the app logs folder",
        ));
    }

    let bytes = fs::read(&file)?;
    let limit = max_bytes.clamp(1, LOG_TAIL_MAX_BYTES);
    let start = bytes.len().saturating_sub(limit);
    Ok(String::from_utf8_lossy(&bytes[start..]).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    pub(crate) struct TestDir(pub PathBuf);

    impl TestDir {
        pub(crate) fn new(name: &str) -> Self {
            let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = env::temp_dir().join(format!(
                "easyai-core-{name}-{}-{unique}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("test dir");
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn appdata_wins_then_userprofile_fallback() {
        let from_appdata = data_dir_from(|name| match name {
            "APPDATA" => Some(OsString::from(r"C:\Users\vol\AppData\Roaming")),
            _ => None,
        });
        assert_eq!(
            from_appdata,
            PathBuf::from(r"C:\Users\vol\AppData\Roaming").join("KONX")
        );

        let from_profile = data_dir_from(|name| match name {
            "USERPROFILE" => Some(OsString::from(r"C:\Users\vol")),
            _ => None,
        });
        assert_eq!(
            from_profile,
            PathBuf::from(r"C:\Users\vol")
                .join("AppData")
                .join("Roaming")
                .join("KONX")
        );

        let legacy = legacy_data_dir_from(|name| match name {
            "APPDATA" => Some(OsString::from(r"C:\Users\vol\AppData\Roaming")),
            _ => None,
        });
        assert_eq!(
            legacy,
            PathBuf::from(r"C:\Users\vol\AppData\Roaming").join("EasyAI")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_home_maps_to_application_support() {
        let from_home = data_dir_from(|name| match name {
            "HOME" => Some(OsString::from("/Users/vol")),
            // macOS must prefer HOME even if a Windows-style variable leaks in.
            "APPDATA" => Some(OsString::from("/tmp/ignored-appdata")),
            _ => None,
        });
        assert_eq!(
            from_home,
            PathBuf::from("/Users/vol")
                .join("Library")
                .join("Application Support")
                .join("KONX")
        );
    }

    #[test]
    fn layout_creates_documented_entries() {
        let dir = TestDir::new("layout");
        let data = dir.0.join("KONX");
        ensure_layout(&data).expect("layout");
        assert!(data.is_dir());
        assert!(model_cache_dir(&data).is_dir());
        assert!(logs_dir(&data).is_dir());
        assert_eq!(
            device_key_path(&data),
            data.join("device-key.json"),
            "sidecar receives this exact path via DEVICE_KEY_PATH"
        );
        assert!(!policy_path(&data).exists());
    }

    #[test]
    fn policy_round_trip_and_missing_file() {
        let dir = TestDir::new("policy");
        let data = dir.0.join("KONX");
        assert_eq!(read_policy(&data).unwrap(), None);

        let policy = Policy {
            enabled: true,
            backend: "canned".into(),
            vram_budget_mib: 4096,
            ..Policy::default()
        };
        let written = write_policy(&data, &policy).expect("write policy");
        assert!(written.ends_with("policy.json"));
        assert_eq!(read_policy(&data).unwrap(), Some(policy));
    }

    #[test]
    fn log_tail_reads_only_the_end_of_a_log_inside_the_logs_folder() {
        let dir = TestDir::new("log-tail");
        let data = dir.0.join("KONX");
        ensure_layout(&data).expect("layout");
        let log = log_path(&data, 1);
        fs::write(&log, format!("HEAD-MARKER\n{}", "x".repeat(4096))).expect("write log");

        let tail = read_log_tail(&data, &log, 1024).expect("tail");
        assert_eq!(tail.len(), 1024);
        assert!(!tail.contains("HEAD-MARKER"));

        let whole = read_log_tail(&data, &log, 64 * 1024).expect("whole");
        assert!(whole.starts_with("HEAD-MARKER"));

        // Callers cannot ask for more than the hard cap.
        let capped = read_log_tail(&data, &log, usize::MAX).expect("capped");
        assert_eq!(capped.len(), whole.len());
    }

    #[test]
    fn log_tail_refuses_files_outside_the_logs_folder() {
        let dir = TestDir::new("log-tail-guard");
        let data = dir.0.join("KONX");
        ensure_layout(&data).expect("layout");
        let policy = policy_path(&data);
        fs::write(&policy, "{}").expect("write policy");

        let error = read_log_tail(&data, &policy, 1024).expect_err("must refuse");
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);

        let outside = dir.0.join("outside.log");
        fs::write(&outside, "secret").expect("write outside");
        let error = read_log_tail(&data, &outside, 1024).expect_err("must refuse");
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    }

    #[test]
    fn wipe_credentials_removes_only_the_device_credentials() {
        let dir = TestDir::new("wipe-credentials");
        let data = dir.0.join("KONX");
        ensure_layout(&data).expect("layout");
        fs::create_dir_all(model_cache_dir(&data).join("sha256")).expect("cache dir");
        fs::write(refresh_token_path(&data), "refresh-token\n").expect("refresh token");
        fs::write(device_key_path(&data), "{\"privateKeyPem\":\"secret\"}").expect("device key");
        fs::write(policy_path(&data), "{}").expect("policy");
        let weights = model_cache_dir(&data).join("sha256").join("weights.gguf");
        fs::write(&weights, b"weights").expect("weights");
        let log = log_path(&data, 1);
        fs::write(&log, "log line").expect("log");

        wipe_credentials(&data).expect("wipe");

        assert!(!refresh_token_path(&data).exists());
        assert!(!device_key_path(&data).exists());
        // Everything that is not a credential survives: policy, logs, cache.
        assert!(policy_path(&data).exists());
        assert!(log.exists());
        assert!(weights.exists());

        // Idempotent: a second revoke with nothing left to remove is fine.
        wipe_credentials(&data).expect("second wipe");
    }

    #[test]
    fn write_policy_rejects_invalid_active_hours_and_leaves_old_file() {
        let dir = TestDir::new("policy-invalid");
        let data = dir.0.join("KONX");
        let good = Policy {
            enabled: true,
            ..Policy::default()
        };
        write_policy(&data, &good).unwrap();

        let bad = Policy {
            enabled: true,
            active_hours: Some(crate::policy::ActiveHours {
                start: "08:00".into(),
                end: "08:00".into(),
                days: None,
            }),
            ..Policy::default()
        };
        assert!(write_policy(&data, &bad).is_err());
        assert_eq!(read_policy(&data).unwrap(), Some(good));
    }

    #[test]
    fn data_dir_is_konx_and_legacy_is_easyai() {
        assert_eq!(DATA_DIR_NAME, "KONX");
        assert_eq!(LEGACY_DATA_DIR_NAME, "EasyAI");
    }

    #[test]
    fn migration_copies_session_files_and_never_overwrites() {
        let dir = TestDir::new("migration");
        let legacy = dir.0.join("EasyAI");
        let target = dir.0.join("KONX");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(device_key_path(&legacy), b"device").unwrap();
        fs::write(refresh_token_path(&legacy), b"refresh").unwrap();
        fs::write(policy_path(&legacy), b"policy").unwrap();

        let copied = migrate_legacy_session(&legacy, &target).unwrap();
        assert_eq!(copied.len(), 3);
        assert_eq!(fs::read(device_key_path(&target)).unwrap(), b"device");
        assert_eq!(fs::read(refresh_token_path(&target)).unwrap(), b"refresh");
        assert_eq!(fs::read(policy_path(&target)).unwrap(), b"policy");

        fs::write(device_key_path(&legacy), b"new-device").unwrap();
        let copied_again = migrate_legacy_session(&legacy, &target).unwrap();
        assert!(copied_again.is_empty());
        assert_eq!(fs::read(device_key_path(&target)).unwrap(), b"device");
        assert_eq!(fs::read(device_key_path(&legacy)).unwrap(), b"new-device");
    }

    #[test]
    fn migration_failure_resolves_to_legacy_with_warning() {
        let dir = TestDir::new("migration-fallback");
        let legacy = dir.0.join("EasyAI");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(device_key_path(&legacy), b"device").unwrap();
        let blocked_target = dir.0.join("KONX");
        fs::write(&blocked_target, b"not-a-directory").unwrap();

        let resolution = resolve_data_dir_from(blocked_target, legacy.clone());
        assert_eq!(resolution.path, legacy);
        assert!(resolution.legacy_fallback);
        assert!(resolution.warning.unwrap().contains("EasyAI"));
    }

    #[test]
    fn existing_konx_session_wins_without_copying() {
        let dir = TestDir::new("existing-konx");
        let legacy = dir.0.join("EasyAI");
        let target = dir.0.join("KONX");
        fs::create_dir_all(&legacy).unwrap();
        fs::create_dir_all(&target).unwrap();
        fs::write(device_key_path(&legacy), b"legacy-device").unwrap();
        fs::write(device_key_path(&target), b"konx-device").unwrap();

        let resolution = resolve_data_dir_from(target.clone(), legacy);
        assert_eq!(resolution.path, target);
        assert!(!resolution.legacy_fallback);
        assert_eq!(
            fs::read(device_key_path(&resolution.path)).unwrap(),
            b"konx-device"
        );
    }

    #[test]
    fn failed_migration_rolls_back_partial_copy_and_falls_back() {
        let dir = TestDir::new("migration-rollback");
        let legacy = dir.0.join("EasyAI");
        let target = dir.0.join("KONX");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(device_key_path(&legacy), b"device").unwrap();
        // A directory where the second session file belongs makes the copy
        // fail after `device-key.json` already reached the target.
        fs::create_dir_all(refresh_token_path(&legacy)).unwrap();
        fs::write(policy_path(&legacy), b"policy").unwrap();

        assert!(migrate_legacy_session(&legacy, &target).is_err());
        // The copied device key must not survive: otherwise the next launch
        // would treat KONX as initialized and skip the retry.
        assert!(!device_key_path(&target).exists());
        assert!(
            !target.exists(),
            "the directory created by this call is removed"
        );
        // Legacy sources are read-only and stay intact.
        assert_eq!(fs::read(device_key_path(&legacy)).unwrap(), b"device");
        assert!(refresh_token_path(&legacy).is_dir());
        assert_eq!(fs::read(policy_path(&legacy)).unwrap(), b"policy");

        let resolution = resolve_data_dir_from(target.clone(), legacy.clone());
        assert_eq!(resolution.path, legacy);
        assert!(resolution.legacy_fallback);
        assert!(resolution.warning.unwrap().contains("EasyAI"));
        // The retry failed the same way; no partial KONX session is accepted.
        assert!(!device_key_path(&target).exists());
    }

    #[test]
    fn failed_migration_keeps_preexisting_target_content() {
        let dir = TestDir::new("migration-rollback-preexisting");
        let legacy = dir.0.join("EasyAI");
        let target = dir.0.join("KONX");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(device_key_path(&legacy), b"device").unwrap();
        fs::create_dir_all(refresh_token_path(&legacy)).unwrap();
        fs::create_dir_all(&target).unwrap();
        let existing = target.join("operator-note.txt");
        fs::write(&existing, b"keep").unwrap();

        assert!(migrate_legacy_session(&legacy, &target).is_err());
        assert!(!device_key_path(&target).exists());
        // A pre-existing file and the pre-existing directory survive rollback.
        assert!(target.is_dir());
        assert_eq!(fs::read(&existing).unwrap(), b"keep");
    }
}
