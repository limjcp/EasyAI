//! Updater install gate and post-update resume marker.
//!
//! The Tauri shell owns the updater plugin wiring; this module keeps the two
//! safety-critical pieces headless and testable:
//!
//! - [`install_blocked`] decides whether a worker state may be stopped for an
//!   install. A job in flight must never be killed by an update.
//! - [`write_update_resume_marker`] / [`take_update_resume_marker`] record
//!   whether the worker was running right before the installer took over, so
//!   the next launch can restore it exactly once.
//!
//! Both are pure filesystem helpers scoped to the resolved KONX data dir: the
//! marker is the file named [`UPDATE_RESUME_FILE`].

use std::fs;
use std::io;
use std::path::Path;

/// Name of the marker file inside the data dir.
pub const UPDATE_RESUME_FILE: &str = "update-resume";

/// True for worker states that must refuse an install. `IDLE` and `DOWN` may
/// proceed; `STARTING`/`PAUSED`/`ERROR` report no job in flight.
pub fn install_blocked(state: &str) -> bool {
    matches!(state, "RESERVED" | "LOADING" | "EXECUTING")
}

/// Records that the worker should auto-resume after an update. `false` clears
/// any previous marker.
///
/// A `true` marker is written to a sibling temp file and renamed into place so
/// a crashed write never leaves a half-written marker behind. No other file is
/// touched.
pub fn write_update_resume_marker(data_dir: &Path, was_running: bool) -> io::Result<()> {
    let path = data_dir.join(UPDATE_RESUME_FILE);
    if !was_running {
        return match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        };
    }

    let temp = data_dir.join(format!("{UPDATE_RESUME_FILE}.tmp"));
    fs::write(&temp, "1\n")?;
    if let Err(error) = fs::rename(&temp, &path) {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    Ok(())
}

/// Reads and removes the marker. A missing marker means "do not auto-resume".
pub fn take_update_resume_marker(data_dir: &Path) -> io::Result<bool> {
    let path = data_dir.join(UPDATE_RESUME_FILE);
    match fs::read(&path) {
        Ok(_) => {
            fs::remove_file(&path)?;
            Ok(true)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

/// Auto-resume requires both the marker and an enabled policy.
pub fn should_auto_resume(marker: bool, policy_enabled: bool) -> bool {
    marker && policy_enabled
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = env::temp_dir().join(format!(
                "easyai-core-update-{name}-{}-{unique}",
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
    fn busy_states_block_install() {
        assert!(install_blocked("RESERVED"));
        assert!(install_blocked("LOADING"));
        assert!(install_blocked("EXECUTING"));
        assert!(!install_blocked("IDLE"));
        assert!(!install_blocked("DOWN"));
    }

    #[test]
    fn marker_round_trips_and_is_consumed_once() {
        let dir = TestDir::new("marker");
        write_update_resume_marker(&dir.0, true).unwrap();
        assert!(take_update_resume_marker(&dir.0).unwrap());
        assert!(!take_update_resume_marker(&dir.0).unwrap()); // consumed
        write_update_resume_marker(&dir.0, true).unwrap();
        write_update_resume_marker(&dir.0, false).unwrap(); // false clears
        assert!(!take_update_resume_marker(&dir.0).unwrap());
    }

    #[test]
    fn auto_resume_requires_marker_and_enabled_policy() {
        assert!(should_auto_resume(true, true));
        assert!(!should_auto_resume(true, false));
        assert!(!should_auto_resume(false, true));
    }
}
