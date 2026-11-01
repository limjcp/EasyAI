//! App data layout (native worker app, Task 4).
//!
//! Everything the desktop app persists lives under `%APPDATA%/EasyAI`:
//!
//! ```text
//! %APPDATA%/EasyAI/
//!   policy.json          contributor policy (Task 5 writes it)
//!   device-key.json      Ed25519 keypair (written by the sidecar on enroll)
//!   model-cache/         content-addressed GGUF cache (Task 2)
//!   logs/                per-launch sidecar stdout/stderr captures
//! ```
//!
//! `APPDATA` is read from the environment (not hard-coded to `C:/Users/...`)
//! so tests and non-standard profiles work; `USERPROFILE` is the documented
//! fallback.

use crate::policy::{Policy, PolicyError};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Directory name under `%APPDATA%`.
pub const DATA_DIR_NAME: &str = "EasyAI";
pub const POLICY_FILE_NAME: &str = "policy.json";
pub const DEVICE_KEY_FILE_NAME: &str = "device-key.json";
pub const MODEL_CACHE_DIR_NAME: &str = "model-cache";
pub const LOGS_DIR_NAME: &str = "logs";

/// `%APPDATA%/EasyAI`, falling back to `%USERPROFILE%/AppData/Roaming/EasyAI`.
#[must_use]
pub fn data_dir() -> PathBuf {
    data_dir_from(|name| env::var_os(name))
}

/// Testable form of [`data_dir`] with an injected environment reader.
#[must_use]
pub fn data_dir_from(mut read: impl FnMut(&str) -> Option<OsString>) -> PathBuf {
    if let Some(app_data) = read("APPDATA").filter(|value| !value.is_empty()) {
        return PathBuf::from(app_data).join(DATA_DIR_NAME);
    }
    if let Some(profile) = read("USERPROFILE").filter(|value| !value.is_empty()) {
        return PathBuf::from(profile)
            .join("AppData")
            .join("Roaming")
            .join(DATA_DIR_NAME);
    }
    PathBuf::from(DATA_DIR_NAME)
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
pub fn model_cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(MODEL_CACHE_DIR_NAME)
}

#[must_use]
pub fn logs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(LOGS_DIR_NAME)
}

/// Creates the data dir plus `model-cache/` and `logs/`. Idempotent.
pub fn ensure_layout(data_dir: &Path) -> io::Result<()> {
    fs::create_dir_all(data_dir)?;
    fs::create_dir_all(model_cache_dir(data_dir))?;
    fs::create_dir_all(logs_dir(data_dir))?;
    Ok(())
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
            PathBuf::from(r"C:\Users\vol\AppData\Roaming").join("EasyAI")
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
                .join("EasyAI")
        );
    }

    #[test]
    fn layout_creates_documented_entries() {
        let dir = TestDir::new("layout");
        let data = dir.0.join("EasyAI");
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
        let data = dir.0.join("EasyAI");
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
    fn write_policy_rejects_invalid_active_hours_and_leaves_old_file() {
        let dir = TestDir::new("policy-invalid");
        let data = dir.0.join("EasyAI");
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
}
