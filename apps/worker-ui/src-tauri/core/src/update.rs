//! Updater install gate and post-update resume marker.
//!
//! The Tauri shell owns the updater plugin wiring; this module keeps the two
//! safety-critical pieces headless and testable:
//!
//! - [`install_blocked`] decides whether a worker state may be stopped for an
//!   install. A job in flight must never be killed by an update.
//! - [`write_update_resume_marker`] / [`peek_update_resume_marker`] /
//!   [`take_update_resume_marker`] record whether the worker was running
//!   right before the installer took over, so the next launch can restore it
//!   exactly once.
//!
//! Both are pure filesystem helpers scoped to the resolved KONX data dir: the
//! marker is the file named [`UPDATE_RESUME_FILE`].

use std::fs;
use std::io;
use std::path::Path;

/// Name of the marker file inside the data dir.
pub const UPDATE_RESUME_FILE: &str = "update-resume";

/// True for worker states that must refuse an install. This is an allowlist:
/// only `IDLE`, `DOWN`, `PAUSED`, and `ERROR` may proceed. Everything else
/// blocks — including `STARTING` (which the supervisor reports when the
/// status endpoint times out on a possibly-`EXECUTING` sidecar) and any
/// unknown state string. Fail closed.
pub fn install_blocked(state: &str) -> bool {
    !matches!(state, "IDLE" | "DOWN" | "PAUSED" | "ERROR")
}

/// Computes the resume intent to record before an install from the live
/// supervisor states and any marker left by an earlier attempt.
///
/// - Any `IDLE` supervisor means a worker was running: resume intent.
/// - Otherwise an existing marker is preserved only when every supervisor is
///   `DOWN` (or there are none), i.e. a retry after a failed attempt whose
///   worker is already stopped.
/// - `PAUSED`/`ERROR` never create intent and do not preserve an existing
///   marker: an explicit user stop/pause wins over a stale marker.
pub fn update_resume_intent(states: &[&str], existing_marker: bool) -> bool {
    if states.iter().any(|state| *state == "IDLE") {
        return true;
    }
    existing_marker && states.iter().all(|state| *state == "DOWN")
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

/// Reads the marker without removing it. A missing marker means false.
pub fn peek_update_resume_marker(data_dir: &Path) -> io::Result<bool> {
    let path = data_dir.join(UPDATE_RESUME_FILE);
    match fs::read(&path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

/// Reads and removes the marker. A missing marker means "do not auto-resume".
pub fn take_update_resume_marker(data_dir: &Path) -> io::Result<bool> {
    if !peek_update_resume_marker(data_dir)? {
        return Ok(false);
    }
    fs::remove_file(data_dir.join(UPDATE_RESUME_FILE))?;
    Ok(true)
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
        assert!(install_blocked("STARTING"));
        assert!(install_blocked("BOGUS"));
        assert!(!install_blocked("IDLE"));
        assert!(!install_blocked("DOWN"));
        assert!(!install_blocked("PAUSED"));
        assert!(!install_blocked("ERROR"));
    }

    #[test]
    fn resume_intent_requires_idle_or_preserves_marker_only_when_down() {
        assert!(update_resume_intent(&["IDLE"], false));
        assert!(update_resume_intent(&["IDLE"], true));
        assert!(!update_resume_intent(&["PAUSED"], false));
        assert!(!update_resume_intent(&["PAUSED"], true));
        assert!(!update_resume_intent(&["ERROR"], false));
        assert!(!update_resume_intent(&["ERROR"], true));
        assert!(update_resume_intent(&["DOWN"], true));
        assert!(update_resume_intent(&[], true));
        assert!(!update_resume_intent(&["DOWN"], false));
        assert!(!update_resume_intent(&[], false));
        assert!(update_resume_intent(&["DOWN", "DOWN"], true));
        assert!(!update_resume_intent(&["DOWN", "PAUSED"], true));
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
    fn peek_does_not_consume_marker() {
        let dir = TestDir::new("peek");
        assert!(!peek_update_resume_marker(&dir.0).unwrap());
        write_update_resume_marker(&dir.0, true).unwrap();
        assert!(peek_update_resume_marker(&dir.0).unwrap());
        assert!(peek_update_resume_marker(&dir.0).unwrap()); // still there
        assert!(take_update_resume_marker(&dir.0).unwrap()); // consumed once
        assert!(!take_update_resume_marker(&dir.0).unwrap());
        assert!(!peek_update_resume_marker(&dir.0).unwrap());
    }

    #[test]
    fn auto_resume_requires_marker_and_enabled_policy() {
        assert!(should_auto_resume(true, true));
        assert!(!should_auto_resume(true, false));
        assert!(!should_auto_resume(false, true));
    }
}
