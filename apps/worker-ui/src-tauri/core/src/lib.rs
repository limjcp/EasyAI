//! Headless lifecycle core for the KONX Worker desktop app (Task 4).
//!
//! The Tauri shell is intentionally thin: this crate owns data-dir layout,
//! `policy.json`, the spawn gate, child-process spawn/kill, the
//! `EASYAI_STATUS_PORT` handshake, bearer status polling, and the bounded
//! restart loop. It has no Tauri dependency, so `cargo test -p
//! easyai-worker-core` runs headless in CI (no window, no WebView2).
//!
//! Frozen public surface for Task 5:
//! - `data_dir()` → `%APPDATA%/KONX`
//! - `resolve_data_dir()` → KONX, copying a legacy EasyAI session on first run
//! - `Supervisor::spawn`, `kill(grace_ms)`, `status()`
//! - `policy::Policy` with the frozen camelCase field names
//! - `StatusView` with uppercase states (`DOWN`, `STARTING`, `PAUSED`,
//!   `ERROR`, or the Task 3 sidecar state).

pub mod backoff;
pub mod bootstrap;
pub mod chat;
pub mod enroll_token;
pub mod http;
pub mod paths;
pub mod platform;
pub mod policy;
pub mod revoke;
pub mod status;
pub mod supervisor;
pub mod update;

pub use paths::{
    data_dir, data_dir_from, device_key_path, ensure_layout, legacy_data_dir, legacy_data_dir_from,
    log_path, logs_dir, migrate_legacy_session, model_cache_dir, policy_path, read_log_tail,
    read_policy, refresh_token_path, resolve_data_dir, resolve_data_dir_from, wipe_credentials,
    write_policy, DataDirResolution, DATA_DIR_NAME, LEGACY_DATA_DIR_NAME, LOG_TAIL_MAX_BYTES,
};
pub use bootstrap::{SetupManager, SetupStatus};
pub use chat::{
    validate_messages, ChatError, WorkerChatMessage, WorkerChatResult, CHAT_MAX_CONTENT_CHARS,
    CHAT_MAX_MESSAGES, CHAT_TIMEOUT_MS,
};
pub use enroll_token::{
    request_enroll_token, EnrollTokenError, ENROLL_TOKEN_TIMEOUT, ENROLL_TOKEN_TIMEOUT_MS,
};
pub use policy::{
    gate, ActiveHours, ActiveHoursWindow, GateDecision, LocalMoment, Policy, PolicyError,
};
pub use revoke::{revoke_worker, RevokeError, REVOKE_TIMEOUT_MS};
pub use status::{SidecarStatus, StatusView};
pub use supervisor::{
    build_child_env, parse_status_port_line, ControlStatus, IdleSource, SpawnError, Supervisor,
    SupervisorOptions,
};
pub use update::{
    install_blocked, should_auto_resume, take_update_resume_marker, write_update_resume_marker,
    UPDATE_RESUME_FILE,
};
