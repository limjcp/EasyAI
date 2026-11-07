//! In-app worker revocation (parked follow-ups, Task 3).
//!
//! Revoke is a one-way, fail-safe sequence:
//!
//! 1. ask the sidecar to call the control plane's
//!    `POST /v1/worker/revoke-self` (the sidecar holds the in-memory session);
//! 2. only after the server confirms, wipe the local device credentials;
//! 3. stop the sidecar last.
//!
//! A failure at step 1 keeps every local credential so the operator can retry;
//! the UI shows the error instead of claiming a revocation that did not happen.
//! Nothing here touches `policy.json`, logs, or the model cache.

use crate::http;
use crate::paths;
use std::fmt;
use std::path::Path;
use std::time::Duration;

/// Budget for the sidecar's `POST /revoke`. Longer than the sidecar's own
/// 15 s outbound request budget so the core does not give up (and keep
/// credentials) while the server call is still resolving.
pub const REVOKE_TIMEOUT_MS: u64 = 20_000;

/// Why a revoke did not complete. `Display` is the sentence the UI shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevokeError {
    /// The sidecar is not running with a live session, so nothing could be
    /// sent to the control plane.
    NoSession(String),
    /// The server (or the transport to it) refused the revocation.
    Server(String),
    /// The server revoked the worker but a local credential could not be
    /// removed.
    Credentials(String),
}

impl fmt::Display for RevokeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoSession(message) | Self::Server(message) | Self::Credentials(message) => {
                formatter.write_str(message)
            }
        }
    }
}

impl std::error::Error for RevokeError {}

impl RevokeError {
    /// Stable machine code for the UI.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoSession(_) => "REVOKE_NO_SESSION",
            Self::Server(_) => "REVOKE_FAILED",
            Self::Credentials(_) => "REVOKE_CREDENTIALS",
        }
    }
}

/// Fail-safe ordering shared by production and tests: server revoke, then the
/// credential wipe, then the sidecar stop.
///
/// A server failure returns before touching credentials. A wipe failure still
/// stops the sidecar (the server has already revoked the worker, so leaving it
/// running only produces failed heartbeats) and surfaces the wipe error.
pub(crate) fn sequence(
    server_revoke: impl FnOnce() -> Result<(), String>,
    wipe: impl FnOnce() -> Result<(), String>,
    stop: impl FnOnce(),
) -> Result<(), RevokeError> {
    server_revoke().map_err(RevokeError::Server)?;
    let wiped = wipe();
    stop();
    wiped.map_err(RevokeError::Credentials)
}

/// Revokes the worker through the sidecar, wipes the local credentials only
/// after the server confirmed, and finally stops the sidecar.
///
/// `stop` is the supervisor's kill so the caller cannot accidentally reorder
/// the last step. An absent sidecar/port/token is reported before any local
/// file is touched.
pub fn revoke_worker(
    data_dir: &Path,
    port: u16,
    token: &str,
    timeout: Duration,
    stop: impl FnOnce(),
) -> Result<(), RevokeError> {
    if port == 0 || token.trim().is_empty() {
        return Err(RevokeError::NoSession(
            "The worker is not running, so it cannot revoke itself. Start it, wait for Status to show it is ready, then choose Revoke again."
                .to_string(),
        ));
    }

    sequence(
        || http::post_revoke(port, token, timeout),
        || {
            paths::wipe_credentials(data_dir)
                .map_err(|error| format!("the worker was revoked, but its saved credentials could not be removed: {error}"))
        },
        stop,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths;
    use std::cell::{Cell, RefCell};
    use std::fs;
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::thread;
    use std::time::Duration;

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(name: &str) -> Self {
            let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "easyai-revoke-{name}-{}-{unique}",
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

    fn with_credentials(data: &std::path::Path) {
        fs::create_dir_all(paths::model_cache_dir(data).join("sha256")).expect("cache dir");
        fs::write(paths::refresh_token_path(data), "refresh-token\n").expect("refresh token");
        fs::write(
            paths::device_key_path(data),
            "{\"privateKeyPem\":\"secret\"}",
        )
        .expect("device key");
        fs::write(paths::policy_path(data), "{}").expect("policy");
        fs::write(
            paths::model_cache_dir(data)
                .join("sha256")
                .join("weights.gguf"),
            b"weights",
        )
        .expect("weights");
    }

    /// Single-request loopback stub: records the request, answers `status`.
    fn stub_sidecar(status: &'static str) -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("stub address").port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut raw = vec![0u8; 4096];
            let read = stream.read(&mut raw).expect("read request");
            let response =
                format!("{status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}");
            stream
                .write_all(response.as_bytes())
                .expect("write response");
            String::from_utf8_lossy(&raw[..read]).into_owned()
        });
        (port, handle)
    }

    #[test]
    fn revokes_before_wiping_and_stops_last() {
        let order = RefCell::new(Vec::new());

        sequence(
            || {
                order.borrow_mut().push("revoke");
                Ok(())
            },
            || {
                order.borrow_mut().push("wipe");
                Ok(())
            },
            || order.borrow_mut().push("stop"),
        )
        .expect("sequence");

        assert_eq!(*order.borrow(), vec!["revoke", "wipe", "stop"]);
    }

    #[test]
    fn server_failure_keeps_credentials_and_stops_nothing() {
        let wiped = Cell::new(false);
        let stopped = Cell::new(false);

        let error = sequence(
            || Err("the worker request failed: POST /v1/worker/revoke-self".to_string()),
            || {
                wiped.set(true);
                Ok(())
            },
            || stopped.set(true),
        )
        .expect_err("server failure must surface");

        assert_eq!(error.code(), "REVOKE_FAILED");
        assert!(error.to_string().contains("revoke-self"), "{error}");
        assert!(!wiped.get(), "credentials must be kept on a server failure");
        assert!(!stopped.get(), "a half-revoked worker must keep running");
    }

    #[test]
    fn end_to_end_revoke_wipes_credentials_but_keeps_the_model_cache() {
        let dir = TestDir::new("end-to-end");
        let data = dir.0.join("EasyAI");
        with_credentials(&data);
        let (port, handle) = stub_sidecar("HTTP/1.1 200 OK");

        let stopped = Cell::new(false);
        revoke_worker(&data, port, "tok", Duration::from_secs(2), || {
            stopped.set(true);
        })
        .expect("revoke");

        let request = handle.join().expect("stub thread");
        assert!(
            request.starts_with("POST /revoke HTTP/1.1\r\n"),
            "{request}"
        );
        assert!(
            request.contains("Authorization: Bearer tok\r\n"),
            "{request}"
        );
        assert!(!paths::refresh_token_path(&data).exists());
        assert!(!paths::device_key_path(&data).exists());
        assert!(paths::policy_path(&data).exists());
        assert!(paths::model_cache_dir(&data)
            .join("sha256")
            .join("weights.gguf")
            .exists());
        assert!(stopped.get(), "the sidecar must be stopped last");
    }

    #[test]
    fn server_failure_in_the_real_sequence_keeps_credentials() {
        let dir = TestDir::new("server-failure");
        let data = dir.0.join("EasyAI");
        with_credentials(&data);
        let (port, handle) = stub_sidecar("HTTP/1.1 503 Service Unavailable");

        let stopped = Cell::new(false);
        let error = revoke_worker(&data, port, "tok", Duration::from_secs(2), || {
            stopped.set(true);
        })
        .expect_err("503 must surface");

        let _ = handle.join().expect("stub thread");
        assert_eq!(error.code(), "REVOKE_FAILED");
        assert!(
            error.to_string().contains("no active server session"),
            "{error}"
        );
        assert!(paths::refresh_token_path(&data).exists());
        assert!(paths::device_key_path(&data).exists());
        assert!(!stopped.get());
    }

    #[test]
    fn a_missing_sidecar_is_reported_without_wiping_credentials() {
        let dir = TestDir::new("no-sidecar");
        let data = dir.0.join("EasyAI");
        with_credentials(&data);

        let error = revoke_worker(&data, 0, "", Duration::from_secs(1), || {})
            .expect_err("no session must fail");

        assert_eq!(error.code(), "REVOKE_NO_SESSION");
        assert!(paths::refresh_token_path(&data).exists());
        assert!(paths::device_key_path(&data).exists());
    }
}
