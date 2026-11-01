//! Headless sidecar lifecycle tests (native worker app, Task 4).
//!
//! Run with:
//! `cargo test --manifest-path src-tauri/Cargo.toml -p easyai-worker-core`
//! (equivalently `pnpm --filter @easyai/worker-ui test` from the repo root).
//!
//! Every test spawns the real stub executable with Node, so this exercises the
//! same process boundary, stdout handshake, bearer auth, and stdin shutdown as
//! production. No Tauri window, WebView2, or display is involved.

use easyai_worker_core::{
    LocalMoment, Policy, SpawnError, StatusView, Supervisor, SupervisorOptions,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/stub-sidecar.mjs"
);

fn worker_dir() -> PathBuf {
    // core -> src-tauri -> worker-ui -> apps -> apps/worker
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("..")
        .join("worker")
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "easyai-lifecycle-{name}-{}-{unique}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create test dir");
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Kills the child on test failure so a failed assertion never leaks a node
/// process into the rest of the suite.
struct Session {
    supervisor: Arc<Supervisor>,
}

impl Session {
    fn spawn(options: SupervisorOptions) -> Self {
        match Supervisor::spawn(options) {
            Ok(supervisor) => Self { supervisor },
            Err(error) => panic!("spawn should succeed: {error}"),
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.supervisor.kill(500);
    }
}

fn stub_options(data_dir: &Path) -> SupervisorOptions {
    let mut options = SupervisorOptions::new("node", data_dir);
    options.args = vec![FIXTURE.to_string()];
    options.max_restarts = 5;
    options.backoff_base_ms = 5;
    options.backoff_max_ms = 50;
    options
}

fn wait_for_state(supervisor: &Supervisor, states: &[&str], timeout: Duration) -> StatusView {
    let deadline = Instant::now() + timeout;
    loop {
        let view = supervisor.status();
        if states.contains(&view.state.as_str()) {
            return view;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {states:?}; last state={} restarts={} last_error={:?}",
            view.state,
            view.restarts,
            view.last_error
        );
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn spawn_reports_idle_then_kill_returns_down() {
    let dir = TempDir::new("spawn-status");
    let data_dir = dir.0.join("EasyAI");
    let marker = dir.0.join("marker.txt");
    let env_dump = dir.0.join("env.json");

    let mut options = stub_options(&data_dir);
    options.args.push("--marker".into());
    options.args.push(marker.display().to_string());
    options.args.push("--env-dump".into());
    options.args.push(env_dump.display().to_string());
    options.env.insert("BACKEND".into(), "canned".into());

    let session = Session::spawn(options);
    let view = wait_for_state(
        &session.supervisor,
        &["IDLE"],
        Duration::from_secs(15),
    );
    assert_eq!(view.jobs_completed, 7);
    assert_eq!(view.tokens_produced, 11);
    assert_eq!(view.restarts, 0);

    // Core-owned env: fresh 64-char token, data-dir device key, stdin control.
    let dump: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&env_dump).expect("env dump")).expect("json");
    assert_eq!(dump["BACKEND"], "canned");
    assert_eq!(dump["SIDECAR_CONTROL_STDIN"], "1");
    assert_eq!(
        dump["DEVICE_KEY_PATH"],
        data_dir.join("device-key.json").display().to_string()
    );
    let token = dump["SIDECAR_STATUS_TOKEN"]
        .as_str()
        .expect("token injected");
    assert_eq!(token.len(), 64, "32 random bytes as hex");
    assert!(token.chars().all(|character| character.is_ascii_hexdigit()));

    // Graceful stop: the stub records that it saw the stdin line, not a kill.
    let started = Instant::now();
    session.supervisor.kill(2_000);
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "kill should not wait for the hard-kill grace after a graceful exit"
    );
    assert_eq!(session.supervisor.status().state, "DOWN");
    assert_eq!(
        fs::read_to_string(&marker).expect("graceful marker"),
        "graceful"
    );

    // Idempotent.
    session.supervisor.kill(50);
    assert_eq!(session.supervisor.status().state, "DOWN");
    assert!(session.supervisor.control_status().pid.is_none());
}

#[test]
fn crash_loop_stops_after_exactly_five_restarts() {
    let dir = TempDir::new("backoff");
    let data_dir = dir.0.join("EasyAI");
    let spawn_log = dir.0.join("spawns.txt");

    let mut options = stub_options(&data_dir);
    options.args.push("--exit-immediately".into());
    options.args.push("--spawn-log".into());
    options.args.push(spawn_log.display().to_string());

    let session = Session::spawn(options);
    let view = wait_for_state(
        &session.supervisor,
        &["ERROR"],
        Duration::from_secs(20),
    );
    assert_eq!(view.state, "ERROR");
    assert_eq!(view.restarts, 5);
    assert!(view
        .last_error
        .as_deref()
        .unwrap_or_default()
        .contains("code 1"));

    let control = session.supervisor.control_status();
    assert_eq!(control.state, "ERROR");
    assert_eq!(control.restarts, 5, "five restarts after the initial launch");
    assert_eq!(control.attempts, 6, "initial launch + five restarts");
    assert!(control.pid.is_none());

    // Independent evidence from the stub itself.
    let launches = fs::read_to_string(&spawn_log)
        .expect("spawn log")
        .lines()
        .filter(|line| !line.trim().is_empty())
        .count();
    assert_eq!(launches, 6);

    // A stopped supervisor reports DOWN, not a stale ERROR.
    session.supervisor.kill(50);
    assert_eq!(session.supervisor.status().state, "DOWN");
}

#[test]
fn restart_strips_the_single_use_enroll_token() {
    let dir = TempDir::new("restart-enroll");
    let data_dir = dir.0.join("EasyAI");
    let spawn_log = dir.0.join("spawns.txt");

    let mut options = stub_options(&data_dir);
    options.args.push("--exit-immediately".into());
    options.args.push("--spawn-log".into());
    options.args.push(spawn_log.display().to_string());
    options.env.insert("ENROLL_TOKEN".into(), "seed-enroll-task6".into());
    options.max_restarts = 2;

    let session = Session::spawn(options);
    wait_for_state(
        &session.supervisor,
        &["ERROR"],
        Duration::from_secs(20),
    );

    // C-1: the single-use token is only allowed on the initial launch; both
    // automatic restarts must fall back to the persisted refresh token.
    let lines: Vec<String> = fs::read_to_string(&spawn_log)
        .expect("spawn log")
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_string)
        .collect();
    assert_eq!(lines.len(), 3, "initial launch + two restarts");
    assert!(
        lines[0].contains("enroll=present"),
        "first launch must carry ENROLL_TOKEN: {lines:?}"
    );
    for line in &lines[1..] {
        assert!(
            line.contains("enroll=absent"),
            "restarts must not replay ENROLL_TOKEN: {lines:?}"
        );
    }
}

#[test]
fn resume_strips_the_single_use_enroll_token() {
    let dir = TempDir::new("resume-enroll");
    let spawn_log = dir.0.join("spawns.txt");

    let mut options = stub_options(&dir.0.join("EasyAI"));
    options.args.push("--spawn-log".into());
    options.args.push(spawn_log.display().to_string());
    options.env.insert("ENROLL_TOKEN".into(), "seed-enroll-task6".into());

    let session = Session::spawn(options);
    wait_for_state(&session.supervisor, &["IDLE"], Duration::from_secs(15));

    session.supervisor.pause(2_000);
    assert_eq!(session.supervisor.status().state, "PAUSED");
    session.supervisor.resume().expect("resume");
    wait_for_state(&session.supervisor, &["IDLE"], Duration::from_secs(15));

    // An operator resume is a new launch of the same supervisor, not a first
    // run: replaying a consumed enroll token would register-fail.
    let lines: Vec<String> = fs::read_to_string(&spawn_log)
        .expect("spawn log")
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_string)
        .collect();
    assert_eq!(lines.len(), 2, "initial launch + resume");
    assert!(lines[0].contains("enroll=present"), "lines: {lines:?}");
    assert!(
        lines[1].contains("enroll=absent"),
        "resume must not replay ENROLL_TOKEN: {lines:?}"
    );
}

#[test]
fn disabled_policy_refuses_to_spawn_before_touching_disk() {
    let dir = TempDir::new("gate-disabled");
    let data_dir = dir.0.join("EasyAI");
    let mut options = stub_options(&data_dir);
    options.policy = Some(Policy {
        enabled: false,
        ..Policy::default()
    });

    match Supervisor::spawn(options) {
        Err(SpawnError::Disabled(message)) => {
            assert!(message.contains("disabled"), "message: {message}");
        }
        Err(other) => panic!("expected Disabled, got {other:?}"),
        Ok(_) => panic!("disabled policy must not spawn"),
    }
    assert!(!data_dir.exists(), "gate runs before any side effect");
}

#[test]
fn active_hours_gate_refuses_outside_the_window() {
    let dir = TempDir::new("gate-hours");
    let mut options = stub_options(&dir.0.join("EasyAI"));
    options.policy = Some(Policy {
        enabled: true,
        active_hours: Some(easyai_worker_core::ActiveHours {
            start: "13:00".into(),
            end: "14:00".into(),
            days: None,
        }),
        ..Policy::default()
    });
    options.now = Some(LocalMoment {
        weekday: 3,
        minute_of_day: 12 * 60,
    });

    match Supervisor::spawn(options) {
        Err(SpawnError::OutsideActiveHours(message)) => {
            assert!(message.contains("active-hours"), "message: {message}");
        }
        Err(other) => panic!("expected OutsideActiveHours, got {other:?}"),
        Ok(_) => panic!("outside the window must not spawn"),
    }
}

#[test]
fn idle_gate_refuses_recent_input_and_fails_closed_when_unknown() {
    let dir = TempDir::new("gate-idle");
    let mut busy = stub_options(&dir.0.join("EasyAI"));
    busy.policy = Some(Policy {
        enabled: true,
        idle_only_minutes: 5,
        ..Policy::default()
    });
    busy.idle = easyai_worker_core::IdleSource::Fixed(Some(60_000));
    match Supervisor::spawn(busy) {
        Err(SpawnError::NotIdle(message)) => {
            assert!(message.contains("idle"), "message: {message}");
        }
        Err(other) => panic!("expected NotIdle, got {other:?}"),
        Ok(_) => panic!("recent input must not spawn"),
    }

    let mut unknown = stub_options(&dir.0.join("EasyAI"));
    unknown.policy = Some(Policy {
        enabled: true,
        idle_only_minutes: 5,
        ..Policy::default()
    });
    unknown.idle = easyai_worker_core::IdleSource::Fixed(None);
    match Supervisor::spawn(unknown) {
        Err(SpawnError::NotIdle(message)) => {
            assert!(message.contains("cannot determine"), "message: {message}");
        }
        Err(other) => panic!("expected NotIdle, got {other:?}"),
        Ok(_) => panic!("unknown idle time must fail closed"),
    }

    let mut idle_enough = stub_options(&dir.0.join("EasyAI"));
    idle_enough.policy = Some(Policy {
        enabled: true,
        idle_only_minutes: 5,
        ..Policy::default()
    });
    idle_enough.idle = easyai_worker_core::IdleSource::Fixed(Some(10 * 60_000));
    let session = Session::spawn(idle_enough);
    wait_for_state(&session.supervisor, &["IDLE"], Duration::from_secs(15));
}

#[test]
fn pause_stops_the_child_and_blocks_respawn_until_resume() {
    let dir = TempDir::new("pause-resume");
    let session = Session::spawn(stub_options(&dir.0.join("EasyAI")));
    wait_for_state(&session.supervisor, &["IDLE"], Duration::from_secs(15));

    session.supervisor.pause(2_000);
    assert_eq!(session.supervisor.status().state, "PAUSED");
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(
        session.supervisor.status().state,
        "PAUSED",
        "a paused supervisor must not respawn on its own"
    );
    assert!(session.supervisor.control_status().pid.is_none());

    session.supervisor.resume().expect("resume");
    wait_for_state(&session.supervisor, &["IDLE"], Duration::from_secs(15));
    session.supervisor.kill(2_000);
    assert_eq!(session.supervisor.status().state, "DOWN");
}

#[test]
fn kill_falls_back_to_termination_when_graceful_is_ignored() {
    let dir = TempDir::new("hard-kill");
    let marker = dir.0.join("marker.txt");
    let mut options = stub_options(&dir.0.join("EasyAI"));
    options.args.push("--ignore-stdin".into());
    options.args.push("--marker".into());
    options.args.push(marker.display().to_string());

    let session = Session::spawn(options);
    wait_for_state(&session.supervisor, &["IDLE"], Duration::from_secs(15));

    let started = Instant::now();
    session.supervisor.kill(300);
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_millis(250),
        "grace period should be honoured before termination; elapsed {elapsed:?}"
    );
    assert!(elapsed < Duration::from_secs(10), "kill must be bounded");
    assert_eq!(session.supervisor.status().state, "DOWN");
    assert!(
        !marker.exists(),
        "the stub ignored the shutdown line, so no graceful marker may exist"
    );
}

#[test]
fn real_sidecar_reports_unreachable_ollama_as_a_prerequisite() {
    let dir = TempDir::new("ollama");
    let worker = worker_dir();
    assert!(
        worker.join("src").join("index.ts").is_file(),
        "real worker entrypoint not found at {}",
        worker.display()
    );

    let mut options = SupervisorOptions::new("node", dir.0.join("EasyAI"));
    options.args = vec![
        "--import".into(),
        "tsx".into(),
        "src/index.ts".into(),
    ];
    options.cwd = Some(worker);
    // No retries: the first exit is the observable under test.
    options.max_restarts = 0;
    options.env.insert("BACKEND".into(), "ollama".into());
    options.env.insert("OLLAMA_MODEL".into(), "lfm3:latest".into());
    options.env.insert("OLLAMA_HOST".into(), "http://127.0.0.1:9".into());
    options.env.insert("ENROLL_TOKEN".into(), "seed-enroll-task4".into());

    let session = Session::spawn(options);
    let view = wait_for_state(
        &session.supervisor,
        &["ERROR"],
        Duration::from_secs(30),
    );
    let control = session.supervisor.control_status();
    let last_error = control.last_error.unwrap_or_default();
    assert!(
        last_error.contains("code 2"),
        "sidecar must exit 2; last_error={last_error:?}"
    );

    let log_path = control.log_path.expect("log path recorded");
    let log = fs::read_to_string(&log_path).expect("sidecar log");
    assert!(
        log.contains("Ollama is not reachable at http://127.0.0.1:9"),
        "log must name Ollama: {log}"
    );
    assert!(
        log.to_lowercase().contains("prerequisite"),
        "log must say it is a prerequisite: {log}"
    );
    assert!(
        !log.contains("\n    at "),
        "no stack trace may leak into the volunteer-facing log: {log}"
    );
    assert_eq!(view.state, "ERROR");
}
