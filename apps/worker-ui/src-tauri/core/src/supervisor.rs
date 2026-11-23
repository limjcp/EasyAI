//! Sidecar supervisor: spawn, status, graceful stop, bounded restart
//! (native worker app, Task 4).
//!
//! One `Supervisor` owns exactly one child at a time. A monitor thread waits
//! for exit and restarts with exponential backoff; the UI thread never blocks
//! on child I/O. The graceful stop path writes `shutdown` to the child's stdin
//! (the sidecar's `SIDECAR_CONTROL_STDIN` channel) and only terminates the
//! process after the grace expires — Windows has no deliverable SIGTERM.
//!
//! The state machine mirrors design §5.6:
//! `Starting → Running → [Paused | Stopped | Error]` with `restarts` counting
//! failed restarts since the last stable run (`STABLE_RUN_MS`).

use crate::backoff::{
    backoff_delay_ms, DEFAULT_BACKOFF_BASE_MS, DEFAULT_BACKOFF_MAX_MS, DEFAULT_MAX_RESTARTS,
};
use crate::chat::{self, ChatError, WorkerChatMessage, WorkerChatResult};
use crate::http;
use crate::paths;
use crate::platform;
use crate::policy::{self, GateDecision, LocalMoment, Policy};
use crate::revoke::{self, RevokeError};
use crate::status::{SidecarStatus, StatusView};
use serde::Serialize;
use std::collections::BTreeMap;
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// A process that stayed up this long resets the restart counter: slow crash
/// loops should not permanently exhaust the five-restart budget.
const STABLE_RUN_MS: u64 = 60_000;
/// Timeout for one `GET /status` poll.
const STATUS_TIMEOUT_MS: u64 = 1_000;
/// Upper bound for waiting on a terminated child to be reaped.
const REAP_TIMEOUT_MS: u64 = 2_000;
const STATUS_PORT_PREFIX: &str = "EASYAI_STATUS_PORT=";

/// Test seam for the idle gate. Production probes the OS; integration tests
/// inject a value (or `None` to model "cannot determine").
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum IdleSource {
    #[default]
    Probe,
    Fixed(Option<u64>),
}

/// Everything needed to launch and gate a sidecar.
#[derive(Debug, Clone)]
pub struct SupervisorOptions {
    /// Executable (dev: `node`; bundled: the sidecar binary).
    pub program: PathBuf,
    /// Arguments (dev: `--import tsx <worker entry>`).
    pub args: Vec<String>,
    /// Working directory (dev: `apps/worker`, where `tsx` resolves).
    pub cwd: Option<PathBuf>,
    /// Operator environment (`policyToEnv` output) minus core-owned keys.
    pub env: BTreeMap<String, String>,
    /// Resolved data dir (`%APPDATA%/KONX`, or `%APPDATA%/EasyAI` while a
    /// legacy-fallback launch is active); forced into `DEVICE_KEY_PATH`.
    pub data_dir: PathBuf,
    /// Policy used for the spawn gate. `None` = no policy file yet (enroll).
    pub policy: Option<Policy>,
    /// Injected local clock for gate tests.
    pub now: Option<LocalMoment>,
    /// Injected idle time for gate tests.
    pub idle: IdleSource,
    pub max_restarts: u32,
    pub backoff_base_ms: u64,
    pub backoff_max_ms: u64,
}

impl SupervisorOptions {
    #[must_use]
    pub fn new(program: impl Into<PathBuf>, data_dir: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            data_dir: data_dir.into(),
            policy: None,
            now: None,
            idle: IdleSource::Probe,
            max_restarts: DEFAULT_MAX_RESTARTS,
            backoff_base_ms: DEFAULT_BACKOFF_BASE_MS,
            backoff_max_ms: DEFAULT_BACKOFF_MAX_MS,
        }
    }
}

/// Why a spawn/resume was refused. `Display` is the UI sentence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpawnError {
    Disabled(String),
    OutsideActiveHours(String),
    NotIdle(String),
    Policy(String),
    DataDir(String),
    Spawn(String),
}

impl fmt::Display for SpawnError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Disabled(message)
            | Self::OutsideActiveHours(message)
            | Self::NotIdle(message)
            | Self::Policy(message)
            | Self::DataDir(message)
            | Self::Spawn(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for SpawnError {}

impl SpawnError {
    /// Stable machine code for the UI.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::Disabled(_) => "POLICY_DISABLED",
            Self::OutsideActiveHours(_) => "OUTSIDE_ACTIVE_HOURS",
            Self::NotIdle(_) => "NOT_IDLE",
            Self::Policy(_) => "POLICY_INVALID",
            Self::DataDir(_) => "DATA_DIR",
            Self::Spawn(_) => "SPAWN_FAILED",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Desired {
    Run,
    Paused,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RuntimeState {
    Starting,
    Running,
    Paused,
    Stopped,
    Error,
}

struct Inner {
    desired: Desired,
    state: RuntimeState,
    pid: Option<u32>,
    stdin: Option<ChildStdin>,
    status_port: Option<u16>,
    token: Option<String>,
    restarts: u32,
    attempts: u32,
    last_error: Option<String>,
    started_at: Instant,
    log_path: Option<PathBuf>,
}

struct Config {
    data_dir: PathBuf,
    program: PathBuf,
    args: Vec<String>,
    cwd: Option<PathBuf>,
    env: BTreeMap<String, String>,
    policy: Option<Policy>,
    now: Option<LocalMoment>,
    idle: IdleSource,
    max_restarts: u32,
    backoff_base_ms: u64,
    backoff_max_ms: u64,
}

/// A running supervisor. Cheap to wrap in `Arc`; all methods are thread-safe.
pub struct Supervisor {
    id: String,
    config: Config,
    inner: Mutex<Inner>,
    changed: Condvar,
}

/// Supervisor-owned facts the UI may need beyond the sidecar snapshot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlStatus {
    pub id: String,
    pub state: String,
    pub restarts: u32,
    pub attempts: u32,
    pub pid: Option<u32>,
    pub last_error: Option<String>,
    pub log_path: Option<String>,
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn next_id() -> String {
    format!("sidecar-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed))
}

impl Supervisor {
    /// Validates the spawn gate, creates the data layout, and launches the
    /// first child. A refusal leaves no process behind.
    pub fn spawn(options: SupervisorOptions) -> Result<Arc<Self>, SpawnError> {
        evaluate_gate(options.policy.as_ref(), options.now, options.idle)?;

        paths::ensure_layout(&options.data_dir)
            .map_err(|error| SpawnError::DataDir(format!("cannot create data dir: {error}")))?;

        let supervisor = Arc::new(Self {
            id: next_id(),
            config: Config {
                data_dir: options.data_dir,
                program: options.program,
                args: options.args,
                cwd: options.cwd,
                env: options.env,
                policy: options.policy,
                now: options.now,
                idle: options.idle,
                max_restarts: options.max_restarts,
                backoff_base_ms: options.backoff_base_ms,
                backoff_max_ms: options.backoff_max_ms,
            },
            inner: Mutex::new(Inner {
                desired: Desired::Run,
                state: RuntimeState::Starting,
                pid: None,
                stdin: None,
                status_port: None,
                token: None,
                restarts: 0,
                attempts: 0,
                last_error: None,
                started_at: Instant::now(),
                log_path: None,
            }),
            changed: Condvar::new(),
        });

        let child = {
            let mut inner = supervisor.lock();
            supervisor
                .spawn_child(&mut inner)
                .map_err(|error| SpawnError::Spawn(format!("cannot start sidecar: {error}")))?
        };
        supervisor.start_monitor(child);
        Ok(supervisor)
    }

    /// Opaque handle used by the Tauri commands and the UI.
    #[must_use]
    pub fn id(&self) -> &str {
        &self.id
    }

    #[must_use]
    pub fn data_dir(&self) -> &Path {
        &self.config.data_dir
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Current UI-facing status. A live sidecar answer wins; otherwise the
    /// supervisor state is reported (`DOWN`, `STARTING`, `PAUSED`, `ERROR`).
    #[must_use]
    pub fn status(&self) -> StatusView {
        let (state, port, token, restarts, last_error) = {
            let inner = self.lock();
            (
                inner.state,
                inner.status_port,
                inner.token.clone(),
                inner.restarts,
                inner.last_error.clone(),
            )
        };

        match state {
            RuntimeState::Stopped => StatusView::down(restarts, last_error),
            RuntimeState::Paused => StatusView::lifecycle("PAUSED", restarts, last_error),
            RuntimeState::Error => StatusView::lifecycle("ERROR", restarts, last_error),
            RuntimeState::Starting => StatusView::lifecycle("STARTING", restarts, last_error),
            RuntimeState::Running => {
                let (Some(port), Some(token)) = (port, token) else {
                    return StatusView::lifecycle("STARTING", restarts, last_error);
                };
                match http::get_status(port, &token, Duration::from_millis(STATUS_TIMEOUT_MS)) {
                    Ok(status) => StatusView::from_sidecar(status, restarts),
                    Err(error) => StatusView::lifecycle(
                        "STARTING",
                        restarts,
                        Some(format!("status endpoint unavailable: {error}")),
                    ),
                }
            }
        }
    }

    /// Supervisor facts (restart counter, pid, log path) for diagnostics.
    #[must_use]
    pub fn control_status(&self) -> ControlStatus {
        let inner = self.lock();
        ControlStatus {
            id: self.id.clone(),
            state: state_name(inner.state).to_string(),
            restarts: inner.restarts,
            attempts: inner.attempts,
            pid: inner.pid,
            last_error: inner.last_error.clone(),
            log_path: inner
                .log_path
                .as_ref()
                .map(|path| path.display().to_string()),
        }
    }

    /// Graceful stop with a bounded fallback. Idempotent; afterwards the
    /// supervisor refuses restarts until [`Supervisor::resume`].
    pub fn kill(&self, grace_ms: u64) {
        {
            let mut inner = self.lock();
            inner.desired = Desired::Stopped;
            request_graceful(&mut inner);
            self.changed.notify_all();
        }

        if !self.wait_for_pid_gone(grace_ms) {
            if let Some(pid) = self.lock().pid {
                let _ = platform::terminate(pid);
            }
            let _ = self.wait_for_pid_gone(REAP_TIMEOUT_MS);
        }

        let mut inner = self.lock();
        if inner.pid.is_none() {
            inner.state = RuntimeState::Stopped;
        }
        self.changed.notify_all();
    }

    /// Pause = graceful stop + no respawn until [`Supervisor::resume`].
    pub fn pause(&self, grace_ms: u64) {
        {
            let mut inner = self.lock();
            if inner.pid.is_none() {
                inner.desired = Desired::Paused;
                inner.state = RuntimeState::Paused;
                self.changed.notify_all();
                return;
            }
            inner.desired = Desired::Paused;
            request_graceful(&mut inner);
            self.changed.notify_all();
        }

        if !self.wait_for_pid_gone(grace_ms) {
            if let Some(pid) = self.lock().pid {
                let _ = platform::terminate(pid);
            }
            let _ = self.wait_for_pid_gone(REAP_TIMEOUT_MS);
        }

        let mut inner = self.lock();
        if inner.pid.is_none() {
            inner.state = RuntimeState::Paused;
        }
        self.changed.notify_all();
    }

    /// In-app Revoke (parked follow-ups, Task 3): the sidecar calls
    /// `POST /v1/worker/revoke-self` with its in-memory session, then this
    /// supervisor's credentials are wiped, and only then is the child stopped.
    /// A sidecar that is not running (or has not completed the status
    /// handshake) has no session to revoke, so it fails before touching disk.
    pub fn revoke(&self, grace_ms: u64) -> Result<(), RevokeError> {
        let (port, token) = {
            let inner = self.lock();
            (inner.status_port, inner.token.clone())
        };
        let (port, token) = match (port, token) {
            (Some(port), Some(token)) if port > 0 && !token.is_empty() => (port, token),
            _ => {
                return Err(RevokeError::NoSession(
                    "The worker is not running, so it cannot revoke itself. Start it, wait for Status to show it is ready, then choose Revoke again."
                        .to_string(),
                ))
            }
        };

        revoke::revoke_worker(
            &self.config.data_dir,
            port,
            &token,
            Duration::from_millis(revoke::REVOKE_TIMEOUT_MS),
            || self.kill(grace_ms),
        )
    }

    /// One free worker-chat completion through the sidecar (worker-chat
    /// design, Task 2). The core holds the launch token; the sidecar holds the
    /// worker session. Only the transcript goes in and only
    /// `{ output, remaining, limit }` comes out — the port and token never
    /// leave this method.
    ///
    /// The mutex is released before the network call: a 180 s completion must
    /// not block status polls, pause, or kill.
    pub fn chat(
        &self,
        messages: Vec<WorkerChatMessage>,
    ) -> Result<WorkerChatResult, ChatError> {
        chat::validate_messages(&messages)?;

        let (state, port, token) = {
            let inner = self.lock();
            (inner.state, inner.status_port, inner.token.clone())
        };

        match state {
            RuntimeState::Running => {}
            RuntimeState::Starting => {
                return Err(ChatError::unavailable(
                    "The worker is starting. Try again in a moment.".to_string(),
                ))
            }
            RuntimeState::Paused | RuntimeState::Stopped | RuntimeState::Error => {
                return Err(ChatError::no_session())
            }
        }

        let (Some(port), Some(token)) = (port, token) else {
            return Err(ChatError::unavailable(
                "The worker is starting. Try again in a moment.".to_string(),
            ));
        };
        if port == 0 || token.is_empty() {
            return Err(ChatError::no_session());
        }

        http::post_chat(
            port,
            &token,
            &messages,
            Duration::from_millis(chat::CHAT_TIMEOUT_MS),
        )
    }

    /// Spawns again after pause/stop/error and clears the backoff budget. The
    /// local gate is re-evaluated here too: resuming at 03:00 must not bypass
    /// an active-hours window that refused the initial spawn.
    pub fn resume(self: &Arc<Self>) -> Result<(), SpawnError> {
        if let Err(error) = evaluate_gate(
            self.config.policy.as_ref(),
            self.config.now,
            self.config.idle,
        ) {
            let mut inner = self.lock();
            inner.last_error = Some(error.to_string());
            self.changed.notify_all();
            return Err(error);
        }

        let mut inner = self.lock();
        if inner.pid.is_some() {
            inner.desired = Desired::Run;
            return Ok(());
        }
        inner.desired = Desired::Run;
        inner.restarts = 0;
        inner.last_error = None;
        inner.state = RuntimeState::Starting;
        match self.spawn_child(&mut inner) {
            Ok(child) => {
                drop(inner);
                self.start_monitor(child);
                Ok(())
            }
            Err(error) => {
                inner.state = RuntimeState::Error;
                let message = format!("cannot start sidecar: {error}");
                inner.last_error = Some(message.clone());
                self.changed.notify_all();
                Err(SpawnError::Spawn(message))
            }
        }
    }

    fn spawn_child(self: &Arc<Self>, inner: &mut Inner) -> std::io::Result<Child> {
        let attempt = inner.attempts.saturating_add(1);
        let log_path = paths::log_path(&self.config.data_dir, attempt);
        let log = Arc::new(Mutex::new(
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(&log_path)?,
        ));

        let token = platform::random_token_hex();
        // C-1: the enroll token is single-use and must never be replayed. Only
        // the first launch of this supervisor may carry it; automatic restarts
        // and operator resume both fall back to the refresh token persisted by
        // the sidecar (`apps/worker/src/session.ts`).
        let env = build_child_env_for_attempt(
            &self.config.data_dir,
            &self.config.env,
            &token,
            attempt == 1,
        );

        let mut command = Command::new(&self.config.program);
        command
            .args(&self.config.args)
            .envs(&env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(cwd) = &self.config.cwd {
            command.current_dir(cwd);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // A GUI parent must never flash a console window for the sidecar.
            command.creation_flags(platform::CREATE_NO_WINDOW);
        }

        let mut child = command.spawn()?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        append_log(
            &log,
            &format!(
                "=== KONX sidecar launch {attempt} pid={pid} program={} ===\n",
                self.config.program.display()
            ),
        );

        inner.pid = Some(pid);
        inner.stdin = stdin;
        inner.status_port = None;
        inner.token = Some(token);
        inner.attempts = attempt;
        inner.state = RuntimeState::Starting;
        inner.started_at = Instant::now();
        inner.log_path = Some(log_path.clone());

        if let Some(stdout) = stdout {
            self.start_stdout_reader(stdout, Arc::clone(&log));
        }
        if let Some(stderr) = stderr {
            start_log_reader(stderr, log);
        }

        Ok(child)
    }

    fn start_stdout_reader(self: &Arc<Self>, stdout: ChildStdout, log: Arc<Mutex<File>>) {
        let supervisor = Arc::clone(self);
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                append_log(&log, &format!("{line}\n"));
                if let Some(port) = parse_status_port_line(&line) {
                    let mut inner = supervisor.lock();
                    inner.status_port = Some(port);
                    if inner.pid.is_some() {
                        inner.state = RuntimeState::Running;
                    }
                    supervisor.changed.notify_all();
                }
            }
        });
    }

    fn start_monitor(self: &Arc<Self>, child: Child) {
        let supervisor = Arc::clone(self);
        std::thread::spawn(move || supervisor.monitor_loop(child));
    }

    fn monitor_loop(self: Arc<Self>, mut child: Child) {
        'outer: loop {
            let exit_code = child.wait().ok().and_then(|status| status.code());
            let Some(mut delay) = self.record_exit(exit_code) else {
                return;
            };

            loop {
                if !self.wait_while_running(delay) {
                    return;
                }
                let mut inner = self.lock();
                if inner.desired != Desired::Run {
                    return;
                }
                match self.spawn_child(&mut inner) {
                    Ok(next) => {
                        drop(inner);
                        child = next;
                        continue 'outer;
                    }
                    Err(error) => {
                        if inner.restarts >= self.config.max_restarts {
                            inner.state = RuntimeState::Error;
                            inner.last_error = Some(format!(
                                "sidecar failed to start after {} restarts: {error}",
                                inner.restarts
                            ));
                            self.changed.notify_all();
                            return;
                        }
                        inner.restarts = inner.restarts.saturating_add(1);
                        let restart = inner.restarts;
                        delay = Duration::from_millis(backoff_delay_ms(
                            restart,
                            self.config.backoff_base_ms,
                            self.config.backoff_max_ms,
                        ));
                        inner.state = RuntimeState::Starting;
                        inner.last_error = Some(format!(
                            "sidecar failed to start: {error}; restart {restart}/{} in {} ms",
                            self.config.max_restarts,
                            delay.as_millis()
                        ));
                        self.changed.notify_all();
                        drop(inner);
                    }
                }
            }
        }
    }

    /// Applies one exit to the state machine. `None` = stop, `Some(delay)` =
    /// restart after the delay.
    fn record_exit(&self, exit_code: Option<i32>) -> Option<Duration> {
        let mut inner = self.lock();
        inner.pid = None;
        inner.stdin = None;
        inner.status_port = None;
        inner.token = None;

        match inner.desired {
            Desired::Stopped => {
                inner.state = RuntimeState::Stopped;
                self.changed.notify_all();
                return None;
            }
            Desired::Paused => {
                inner.state = RuntimeState::Paused;
                self.changed.notify_all();
                return None;
            }
            Desired::Run => {}
        }

        if inner.started_at.elapsed() >= Duration::from_millis(STABLE_RUN_MS) {
            inner.restarts = 0;
        }

        let exit = exit_code.map_or_else(|| "unknown".to_string(), |code| code.to_string());

        if inner.restarts >= self.config.max_restarts {
            inner.state = RuntimeState::Error;
            inner.last_error = Some(format!(
                "sidecar exited (code {exit}) after {} restarts; giving up",
                inner.restarts
            ));
            self.changed.notify_all();
            return None;
        }

        inner.restarts = inner.restarts.saturating_add(1);
        let restart = inner.restarts;
        let delay = backoff_delay_ms(
            restart,
            self.config.backoff_base_ms,
            self.config.backoff_max_ms,
        );
        inner.state = RuntimeState::Starting;
        inner.last_error = Some(format!(
            "sidecar exited (code {exit}); restart {restart}/{} in {delay} ms",
            self.config.max_restarts
        ));
        self.changed.notify_all();
        Some(Duration::from_millis(delay))
    }

    /// Waits `timeout` unless a stop/pause is requested. Returns true when the
    /// supervisor still wants to run.
    fn wait_while_running(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut inner = self.lock();
        loop {
            if inner.desired != Desired::Run {
                return false;
            }
            let now = Instant::now();
            if now >= deadline {
                return true;
            }
            let (guard, _) = self
                .changed
                .wait_timeout(inner, deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            inner = guard;
        }
    }

    fn wait_for_pid_gone(&self, timeout_ms: u64) -> bool {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut inner = self.lock();
        loop {
            if inner.pid.is_none() {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let (guard, _) = self
                .changed
                .wait_timeout(inner, deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            inner = guard;
        }
    }
}

fn state_name(state: RuntimeState) -> &'static str {
    match state {
        RuntimeState::Starting => "STARTING",
        RuntimeState::Running => "RUNNING",
        RuntimeState::Paused => "PAUSED",
        RuntimeState::Stopped => "DOWN",
        RuntimeState::Error => "ERROR",
    }
}

/// Applies the local policy gate. `None` means no `policy.json` yet (first-run
/// enrollment), which is allowed; a present policy is authoritative.
fn evaluate_gate(
    policy: Option<&Policy>,
    now: Option<LocalMoment>,
    idle: IdleSource,
) -> Result<(), SpawnError> {
    let Some(policy) = policy else {
        return Ok(());
    };
    let now = now.unwrap_or_else(platform::local_moment);
    let idle_ms = match idle {
        IdleSource::Probe => platform::idle_millis(),
        IdleSource::Fixed(value) => value,
    };
    match policy::gate(policy, now, idle_ms) {
        GateDecision::Allow => Ok(()),
        decision @ GateDecision::Disabled => Err(SpawnError::Disabled(decision.message())),
        decision @ GateDecision::OutsideActiveHours => {
            Err(SpawnError::OutsideActiveHours(decision.message()))
        }
        decision @ GateDecision::NotIdle { .. } => Err(SpawnError::NotIdle(decision.message())),
    }
}

/// Writes `shutdown` to the child stdin and closes the pipe. Best effort: a
/// child that already exited has no stdin left.
fn request_graceful(inner: &mut Inner) {
    if let Some(mut stdin) = inner.stdin.take() {
        let _ = stdin.write_all(b"shutdown\n");
        let _ = stdin.flush();
        // Dropping stdin closes the pipe; a parked reader sees EOF.
    }
}

fn append_log(log: &Mutex<File>, text: &str) {
    let mut file = log.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let _ = file.write_all(text.as_bytes());
    let _ = file.flush();
}

fn start_log_reader(stderr: ChildStderr, log: Arc<Mutex<File>>) {
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines() {
            let Ok(line) = line else { break };
            append_log(&log, &format!("{line}\n"));
        }
    });
}

/// Parses the exact Task 3 stdout handshake line. Anything else is ignored.
#[must_use]
pub fn parse_status_port_line(line: &str) -> Option<u16> {
    let raw = line.trim().strip_prefix(STATUS_PORT_PREFIX)?;
    let port: u16 = raw.trim().parse().ok()?;
    (port > 0).then_some(port)
}

/// Core-owned environment on top of the operator's translation:
/// - a fresh `SIDECAR_STATUS_TOKEN` per launch (never persisted),
/// - `DEVICE_KEY_PATH` forced into the app data dir,
/// - `SIDECAR_CONTROL_STDIN=1` for the graceful-stop channel.
///
/// This is the first-launch form: it keeps an operator-supplied `ENROLL_TOKEN`.
/// Automatic restarts use [`build_child_env_for_attempt`] with
/// `include_enroll_token = false` (C-1).
#[must_use]
pub fn build_child_env(
    data_dir: &Path,
    input: &BTreeMap<String, String>,
    token: &str,
) -> BTreeMap<String, String> {
    build_child_env_for_attempt(data_dir, input, token, true)
}

/// Builds the child environment for one launch attempt.
///
/// `include_enroll_token` is true only for the very first launch of a
/// supervisor. The token is single-use on the control plane, so replaying it
/// on a restart or a resume would register-fail and burn the backoff budget;
/// the sidecar instead resumes the session with its persisted refresh token.
/// `RECOVERY_CODE` is likewise first-launch-only: after a successful recovery
/// the sidecar has a refresh token, and replaying the code would end the new
/// session and issue another one on every crash/restart.
#[must_use]
fn build_child_env_for_attempt(
    data_dir: &Path,
    input: &BTreeMap<String, String>,
    token: &str,
    include_enroll_token: bool,
) -> BTreeMap<String, String> {
    let mut env = input.clone();
    if !include_enroll_token {
        env.remove("ENROLL_TOKEN");
        env.remove("RECOVERY_CODE");
    }
    env.insert("SIDECAR_STATUS_TOKEN".to_string(), token.to_string());
    env.insert(
        "DEVICE_KEY_PATH".to_string(),
        paths::device_key_path(data_dir).display().to_string(),
    );
    env.insert("SIDECAR_CONTROL_STDIN".to_string(), "1".to_string());
    env
}

/// Convenience for the Tauri layer: `GET /status` without a live supervisor is
/// not possible (the token dies with the process), so callers use
/// [`Supervisor::status`].
pub fn probe(port: u16, token: &str) -> Result<SidecarStatus, String> {
    http::get_status(port, token, Duration::from_millis(STATUS_TIMEOUT_MS))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read as _;
    use std::net::TcpListener;
    use std::thread;

    /// A supervisor with no child process, for state-gate tests. Port and
    /// token are injected so the chat forward can be exercised without a real
    /// sidecar.
    fn test_supervisor(
        state: RuntimeState,
        port: Option<u16>,
        token: Option<&str>,
    ) -> Supervisor {
        Supervisor {
            id: "test".to_string(),
            config: Config {
                data_dir: std::env::temp_dir(),
                program: PathBuf::from("unused"),
                args: Vec::new(),
                cwd: None,
                env: BTreeMap::new(),
                policy: None,
                now: None,
                idle: IdleSource::Probe,
                max_restarts: 0,
                backoff_base_ms: 1,
                backoff_max_ms: 1,
            },
            inner: Mutex::new(Inner {
                desired: Desired::Run,
                state,
                pid: None,
                stdin: None,
                status_port: port,
                token: token.map(str::to_string),
                restarts: 0,
                attempts: 0,
                last_error: None,
                started_at: Instant::now(),
                log_path: None,
            }),
            changed: Condvar::new(),
        }
    }

    fn chat_stub() -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("stub address").port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut raw = Vec::new();
            let mut buffer = [0u8; 4096];
            let head_end = loop {
                let read = stream.read(&mut buffer).expect("read request");
                if read == 0 {
                    break raw.len();
                }
                raw.extend_from_slice(&buffer[..read]);
                if let Some(position) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
                    break position + 4;
                }
            };
            let head = String::from_utf8_lossy(&raw[..head_end]).into_owned();
            let content_length = head
                .lines()
                .filter_map(|line| line.split_once(':'))
                .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                .unwrap_or(0);
            while raw.len() < head_end + content_length {
                let read = stream.read(&mut buffer).expect("read body");
                if read == 0 {
                    break;
                }
                raw.extend_from_slice(&buffer[..read]);
            }
            let body = r#"{"output":"hi there","remaining":9,"limit":10}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream
                .write_all(response.as_bytes())
                .expect("write response");
            String::from_utf8_lossy(&raw).into_owned()
        });
        (port, handle)
    }

    #[test]
    fn chat_forwards_the_transcript_with_the_launch_token() {
        let (port, handle) = chat_stub();
        let supervisor = test_supervisor(RuntimeState::Running, Some(port), Some("launch-token"));

        let result = supervisor
            .chat(vec![WorkerChatMessage {
                role: "user".to_string(),
                content: "hello".to_string(),
            }])
            .expect("chat");

        let request = handle.join().expect("stub thread");
        assert!(
            request.starts_with("POST /chat HTTP/1.1\r\n"),
            "{request}"
        );
        assert!(
            request.contains("Authorization: Bearer launch-token\r\n"),
            "{request}"
        );
        assert!(request.contains(r#""content":"hello""#), "{request}");
        assert_eq!(result.output, "hi there");
        assert_eq!(result.remaining, 9);
        assert_eq!(result.limit, 10);
    }

    #[test]
    fn chat_without_a_running_worker_is_a_missing_session() {
        for state in [
            RuntimeState::Stopped,
            RuntimeState::Paused,
            RuntimeState::Error,
        ] {
            let supervisor = test_supervisor(state, None, None);
            let error = supervisor
                .chat(vec![WorkerChatMessage {
                    role: "user".to_string(),
                    content: "hello".to_string(),
                }])
                .expect_err("must fail");
            assert_eq!(error.code(), "NO_SESSION", "{state:?}");
            assert!(
                error.to_string().contains("Start the worker first"),
                "{error}"
            );
        }
    }

    #[test]
    fn chat_while_starting_is_unavailable_not_a_request() {
        let supervisor = test_supervisor(RuntimeState::Starting, None, Some("tok"));
        let error = supervisor
            .chat(vec![WorkerChatMessage {
                role: "user".to_string(),
                content: "hello".to_string(),
            }])
            .expect_err("must fail");
        assert_eq!(error.code(), "WORKER_CHAT_UNAVAILABLE");
        assert!(error.to_string().contains("starting"), "{error}");
    }

    #[test]
    fn parses_only_the_status_handshake_line() {
        assert_eq!(
            parse_status_port_line("EASYAI_STATUS_PORT=51234\n"),
            Some(51_234)
        );
        assert_eq!(parse_status_port_line("  EASYAI_STATUS_PORT=1  "), Some(1));
        assert_eq!(parse_status_port_line("EASYAI_STATUS_PORT=0"), None);
        assert_eq!(
            parse_status_port_line("EASYAI_STATUS_PORT=not-a-port"),
            None
        );
        assert_eq!(
            parse_status_port_line("[worker] EASYAI_STATUS_PORT=1"),
            None
        );
        assert_eq!(parse_status_port_line("EASYAI_STATUS_PORT=70000"), None);
        assert_eq!(parse_status_port_line(""), None);
    }

    #[test]
    fn env_injects_fresh_token_and_forces_data_dir_paths() {
        let data_dir = Path::new(r"C:\Users\vol\AppData\Roaming\EasyAI");
        let mut input = BTreeMap::new();
        input.insert("BACKEND".to_string(), "canned".to_string());
        input.insert(
            "DEVICE_KEY_PATH".to_string(),
            r"C:\somewhere\else\device-key.json".to_string(),
        );
        input.insert(
            "SIDECAR_STATUS_TOKEN".to_string(),
            "operator-supplied".to_string(),
        );

        let first = build_child_env(data_dir, &input, "aa");
        let second = build_child_env(data_dir, &input, "bb");

        assert_eq!(first["BACKEND"], "canned");
        assert_eq!(first["SIDECAR_STATUS_TOKEN"], "aa");
        assert_eq!(second["SIDECAR_STATUS_TOKEN"], "bb");
        assert_eq!(
            first["DEVICE_KEY_PATH"],
            paths::device_key_path(data_dir).display().to_string()
        );
        assert_eq!(first["SIDECAR_CONTROL_STDIN"], "1");
    }

    #[test]
    fn restart_env_strips_the_single_use_enroll_token() {
        let data_dir = Path::new(r"C:\Users\vol\AppData\Roaming\EasyAI");
        let mut input = BTreeMap::new();
        input.insert("ENROLL_TOKEN".to_string(), "seed-enroll-once".to_string());
        input.insert("RECOVERY_CODE".to_string(), "krc_recover-once".to_string());
        input.insert("BACKEND".to_string(), "canned".to_string());

        let first = build_child_env_for_attempt(data_dir, &input, "aa", true);
        let restart = build_child_env_for_attempt(data_dir, &input, "bb", false);

        assert_eq!(first["ENROLL_TOKEN"], "seed-enroll-once");
        assert_eq!(first["RECOVERY_CODE"], "krc_recover-once");
        assert!(
            !restart.contains_key("ENROLL_TOKEN"),
            "a restart must not replay the consumed enroll token"
        );
        assert!(
            !restart.contains_key("RECOVERY_CODE"),
            "a restart must not replay the recovery code"
        );
        // Everything else the launch needs is still injected.
        assert_eq!(restart["BACKEND"], "canned");
        assert_eq!(restart["SIDECAR_STATUS_TOKEN"], "bb");
        assert_eq!(restart["SIDECAR_CONTROL_STDIN"], "1");
    }

    #[test]
    fn gate_refusal_leaves_no_process() {
        let options = SupervisorOptions {
            policy: Some(Policy {
                enabled: false,
                ..Policy::default()
            }),
            ..SupervisorOptions::new("definitely-not-a-real-binary", std::env::temp_dir())
        };
        match Supervisor::spawn(options) {
            Err(SpawnError::Disabled(message)) => assert!(message.contains("disabled")),
            Err(other) => panic!("expected Disabled, got {other:?}"),
            Ok(_) => panic!("disabled policy must not spawn"),
        }
    }
}
