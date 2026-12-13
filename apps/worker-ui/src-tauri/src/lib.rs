//! Tauri shell for the KONX Worker app (native worker app, Task 4).
//!
//! This file is deliberately thin: window, tray, command registration, and
//! dev-vs-bundled sidecar resolution. Lifecycle logic lives in
//! `easyai-worker-core` and is tested headless with `cargo test -p
//! easyai-worker-core`.
//!
//! Command names are the frozen Task 5 contract: `spawnSidecar`,
//! `killSidecar`, `sidecarStatus`, plus pause/resume for the tray and the
//! policy/data-dir helpers the screens need.

use easyai_worker_core::update::{peek_update_resume_marker, update_resume_intent};
use easyai_worker_core::{
    ensure_layout, install_blocked, read_log_tail, read_policy, request_enroll_token,
    resolve_data_dir, take_update_resume_marker, write_policy, write_update_resume_marker,
    ChatError, ControlStatus, DataDirResolution, Policy, PolicyError, RevokeError, SetupManager,
    SetupStatus, SpawnError, StatusView, Supervisor, SupervisorOptions, WorkerChatMessage,
    WorkerChatResult,
};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State};

/// Default graceful-stop budget for pause/quit. Mirrors design §5.2.
const DEFAULT_GRACE_MS: u64 = 5_000;

struct AppState {
    /// KONX data directory, or the legacy EasyAI directory for a fallback
    /// launch. Every command and the sidecar use exactly this path.
    data_dir: PathBuf,
    data_dir_legacy_fallback: bool,
    data_dir_warning: Option<String>,
    supervisors: Mutex<HashMap<String, Arc<Supervisor>>>,
    last_handle: Mutex<Option<String>>,
    setup: SetupManager,
}

impl AppState {
    fn new(resolution: DataDirResolution) -> Self {
        Self {
            data_dir: resolution.path,
            data_dir_legacy_fallback: resolution.legacy_fallback,
            data_dir_warning: resolution.warning,
            supervisors: Mutex::new(HashMap::new()),
            last_handle: Mutex::new(None),
            setup: SetupManager::default(),
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Serialized command error: `{ code, message }`.
#[derive(Debug, Serialize)]
struct CoreError {
    code: String,
    message: String,
}

impl CoreError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

impl From<SpawnError> for CoreError {
    fn from(error: SpawnError) -> Self {
        Self::new(error.code(), error.to_string())
    }
}

impl From<PolicyError> for CoreError {
    fn from(error: PolicyError) -> Self {
        Self::new("POLICY_INVALID", error.to_string())
    }
}

impl From<RevokeError> for CoreError {
    fn from(error: RevokeError) -> Self {
        Self::new(error.code(), error.to_string())
    }
}

impl From<ChatError> for CoreError {
    fn from(error: ChatError) -> Self {
        Self::new(error.code(), error.to_string())
    }
}

fn resolve_handle(state: &AppState, handle: Option<String>) -> Option<String> {
    handle.or_else(|| lock(&state.last_handle).clone())
}

fn supervisor_for(state: &AppState, handle: Option<String>) -> Option<Arc<Supervisor>> {
    let handle = resolve_handle(state, handle)?;
    lock(&state.supervisors).get(&handle).cloned()
}

/// `spawnSidecar(env)` → opaque handle. Replaces any previous supervisor so a
/// single app instance never runs two sidecars by accident (policy edits use
/// kill + spawn, per design §5.2).
#[allow(non_snake_case)]
#[tauri::command]
fn spawnSidecar(
    state: State<'_, AppState>,
    env: BTreeMap<String, String>,
) -> Result<String, CoreError> {
    let data_dir = state.data_dir.clone();
    ensure_layout(&data_dir)
        .map_err(|error| CoreError::new("DATA_DIR", format!("cannot create data dir: {error}")))?;
    let policy = read_policy(&data_dir)?;
    let (program, args, cwd) = resolve_launch()?;

    {
        // Stop and drop any previous supervisors: one app instance must never
        // leave an orphan sidecar behind when the operator re-spawns.
        let previous = {
            let mut supervisors = lock(&state.supervisors);
            supervisors
                .drain()
                .map(|(_, supervisor)| supervisor)
                .collect::<Vec<_>>()
        };
        for supervisor in previous {
            supervisor.kill(DEFAULT_GRACE_MS);
        }
    }

    let mut options = SupervisorOptions::new(program, data_dir);
    options.args = args;
    options.cwd = cwd;
    options.env = env;
    options.policy = policy;

    let supervisor = Supervisor::spawn(options)?;
    let handle = supervisor.id().to_string();
    lock(&state.supervisors).insert(handle.clone(), supervisor);
    *lock(&state.last_handle) = Some(handle.clone());
    Ok(handle)
}

/// `killSidecar(handle, graceMs = 5000)` → graceful stop with hard fallback.
#[allow(non_snake_case)]
#[tauri::command]
fn killSidecar(
    state: State<'_, AppState>,
    handle: Option<String>,
    grace_ms: Option<u64>,
) -> Result<(), CoreError> {
    if let Some(supervisor) = supervisor_for(&state, handle) {
        supervisor.kill(grace_ms.unwrap_or(DEFAULT_GRACE_MS));
    }
    Ok(())
}

/// `sidecarStatus(handle)` → Task 3 snapshot or a supervisor state
/// (`DOWN`, `STARTING`, `PAUSED`, `ERROR`). Missing handle = last one; no
/// supervisor at all = `DOWN`.
#[allow(non_snake_case)]
#[tauri::command]
fn sidecarStatus(
    state: State<'_, AppState>,
    handle: Option<String>,
) -> Result<StatusView, CoreError> {
    match supervisor_for(&state, handle) {
        Some(supervisor) => Ok(supervisor.status()),
        None => Ok(StatusView::down(0, None)),
    }
}

#[allow(non_snake_case)]
#[tauri::command]
fn pauseSidecar(
    state: State<'_, AppState>,
    handle: Option<String>,
    grace_ms: Option<u64>,
) -> Result<(), CoreError> {
    if let Some(supervisor) = supervisor_for(&state, handle) {
        supervisor.pause(grace_ms.unwrap_or(DEFAULT_GRACE_MS));
    }
    Ok(())
}

/// `revokeWorker(handle, graceMs = 5000)` → ask the sidecar to revoke this
/// device on the server, wipe the local credentials, then stop it. A failure
/// before the server confirms keeps every credential (fail-safe order).
#[allow(non_snake_case)]
#[tauri::command]
fn revokeWorker(
    state: State<'_, AppState>,
    handle: Option<String>,
    grace_ms: Option<u64>,
) -> Result<(), CoreError> {
    let supervisor = supervisor_for(&state, handle).ok_or_else(|| {
        CoreError::new(
            "REVOKE_NO_SESSION",
            "The worker is not running, so it cannot revoke itself. Start it, wait for Status to show it is ready, then choose Revoke again.",
        )
    })?;
    supervisor.revoke(grace_ms.unwrap_or(DEFAULT_GRACE_MS))?;
    Ok(())
}

#[allow(non_snake_case)]
#[tauri::command]
fn resumeSidecar(state: State<'_, AppState>, handle: Option<String>) -> Result<(), CoreError> {
    if let Some(supervisor) = supervisor_for(&state, handle) {
        supervisor.resume()?;
    }
    Ok(())
}

/// `workerChat(messages)` → one free worker-chat completion (worker-chat
/// design, Task 2). Uses the active supervisor (last launched when `handle`
/// is absent) exactly like `sidecarStatus`; with no supervisor there is no
/// session to chat with. The sidecar port and launch token never cross this
/// boundary, and the webview receives only the reply and allowance.
///
/// A completion may take up to 180 s, so the blocking loopback call runs on a
/// worker thread rather than the Tauri event loop.
#[allow(non_snake_case)]
#[tauri::command]
async fn workerChat(
    state: State<'_, AppState>,
    messages: Vec<WorkerChatMessage>,
) -> Result<WorkerChatResult, CoreError> {
    let supervisor = supervisor_for(&state, None)
        .ok_or_else(|| CoreError::new("NO_SESSION", "Start the worker first."))?;
    tauri::async_runtime::spawn_blocking(move || supervisor.chat(messages))
        .await
        .map_err(|error| CoreError::new("CHAT_FAILED", format!("chat task failed: {error}")))?
        .map_err(CoreError::from)
}

/// `requestEnrollToken(controlPlaneUrl)` → a one-time enrollment token from
/// the KONX server, fetched natively so the WebView never hits a CORS error.
/// The blocking request runs on a worker thread; the token crosses back to
/// the webview once for the single enroll spawn and is never persisted here.
#[allow(non_snake_case)]
#[tauri::command]
async fn requestEnrollToken(control_plane_url: String) -> Result<String, CoreError> {
    tauri::async_runtime::spawn_blocking(move || request_enroll_token(&control_plane_url))
        .await
        .map_err(|error| {
            CoreError::new(
                "ENROLL_TOKEN_FAILED",
                format!("enrollment token task failed: {error}"),
            )
        })?
        .map_err(|error| CoreError::new(error.code(), error.to_string()))
}

/// Diagnostics/detail view: restart counter, pid, log path.
#[allow(non_snake_case)]
#[tauri::command]
fn coreStatus(
    state: State<'_, AppState>,
    handle: Option<String>,
) -> Result<Option<ControlStatus>, CoreError> {
    Ok(supervisor_for(&state, handle).map(|supervisor| supervisor.control_status()))
}

#[allow(non_snake_case)]
#[tauri::command]
fn dataDir(state: State<'_, AppState>) -> String {
    state.data_dir.display().to_string()
}

/// The saved wallet recovery code, written by the sidecar after enrollment or
/// recovery. Reading it never creates one; `None` means this install has not
/// enrolled yet (or the code file was removed).
#[allow(non_snake_case)]
#[tauri::command]
fn readRecoveryCode(state: State<'_, AppState>) -> Result<Option<String>, CoreError> {
    let path = state.data_dir.join("recovery-code");
    match std::fs::read_to_string(&path) {
        Ok(raw) => {
            let code = raw.trim();
            if code.is_empty() {
                Ok(None)
            } else {
                Ok(Some(code.to_string()))
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(CoreError::new(
            "RECOVERY_CODE_READ",
            format!("cannot read the wallet recovery code: {error}"),
        )),
    }
}

/// `dataDirStatus` → resolved data directory plus the safety-critical legacy
/// fallback notice. The frontend must keep the warning visible until it clears.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DataDirStatus {
    path: String,
    legacy_fallback: bool,
    warning: Option<String>,
}

#[allow(non_snake_case)]
#[tauri::command]
fn dataDirStatus(state: State<'_, AppState>) -> DataDirStatus {
    DataDirStatus {
        path: state.data_dir.display().to_string(),
        legacy_fallback: state.data_dir_legacy_fallback,
        warning: state.data_dir_warning.clone(),
    }
}

#[allow(non_snake_case)]
#[tauri::command]
fn loadPolicy(state: State<'_, AppState>) -> Result<Option<Policy>, CoreError> {
    Ok(read_policy(&state.data_dir)?)
}

#[allow(non_snake_case)]
#[tauri::command]
fn savePolicy(state: State<'_, AppState>, policy: Policy) -> Result<String, CoreError> {
    let path = write_policy(&state.data_dir, &policy)?;
    Ok(path.display().to_string())
}

/// One-click setup: detect Ollama, the local server, and the LFM3 model.
#[allow(non_snake_case)]
#[tauri::command]
fn checkWorkerSetup(state: State<'_, AppState>) -> SetupStatus {
    state.setup.check()
}

/// Starts the Ollama/model bootstrap on a background thread.
#[allow(non_snake_case)]
#[tauri::command]
fn startWorkerSetup(state: State<'_, AppState>) -> Result<(), CoreError> {
    state
        .setup
        .start()
        .map_err(|message| CoreError::new("SETUP_START", message))
}

#[allow(non_snake_case)]
#[tauri::command]
fn workerSetupStatus(state: State<'_, AppState>) -> SetupStatus {
    state.setup.status()
}

#[allow(non_snake_case)]
#[tauri::command]
fn cancelWorkerSetup(state: State<'_, AppState>) {
    state.setup.cancel();
}

/// Diagnostics export support: the tail of the sidecar log. The core guards
/// the path (must be inside `<data dir>/logs`) and caps the size, because this
/// is callable from the webview.
#[allow(non_snake_case)]
#[tauri::command]
fn readLogTail(
    state: State<'_, AppState>,
    path: String,
    max_bytes: Option<usize>,
) -> Result<String, CoreError> {
    read_log_tail(
        &state.data_dir,
        Path::new(&path),
        max_bytes.unwrap_or(64 * 1024),
    )
    .map_err(|error| CoreError::new("LOG_READ", format!("cannot read the worker log: {error}")))
}

/// Outcome of [`prepare_for_update`]; camelCase on the wire.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PrepareForUpdateResult {
    was_running: bool,
}

/// `prepareForUpdate()` → authoritative pre-install stop.
///
/// Runs immediately before `update.install()`: re-checks every live worker
/// state (a job may have started during the download), refuses while any job
/// is in flight, records the resume intent first (a marker failure leaves the
/// worker untouched), then stops every supervisor and the setup-started
/// Ollama child and verifies each child was reaped.
#[allow(non_snake_case)]
#[tauri::command]
fn prepareForUpdate(state: State<'_, AppState>) -> Result<PrepareForUpdateResult, CoreError> {
    // Snapshot ALL supervisors first: any blocked state (including STARTING,
    // which can mask an EXECUTING sidecar) refuses the install before any
    // kill or marker write.
    let snapshot = lock(&state.supervisors)
        .values()
        .cloned()
        .collect::<Vec<_>>();
    let states = snapshot
        .iter()
        .map(|supervisor| supervisor.status().state)
        .collect::<Vec<_>>();
    if states.iter().any(|state| install_blocked(state)) {
        return Err(CoreError::new(
            "UPDATE_BUSY",
            "Finish the current job before updating.",
        ));
    }

    // Resume intent: IDLE counts as running; PAUSED/ERROR never do and do not
    // preserve a stale marker. A retry with no live worker (all DOWN / none)
    // preserves the marker written by the first attempt (peek, not take).
    let existing_marker = peek_update_resume_marker(&state.data_dir).map_err(|error| {
        CoreError::new(
            "UPDATE_MARKER",
            format!("cannot read the update resume state: {error}"),
        )
    })?;
    let state_refs = states.iter().map(String::as_str).collect::<Vec<_>>();
    let was_running = update_resume_intent(&state_refs, existing_marker);

    // Record the marker BEFORE stopping anything: if this write fails the
    // worker is untouched, and if a later step fails the resume intent is
    // already durable.
    write_update_resume_marker(&state.data_dir, was_running).map_err(|error| {
        CoreError::new(
            "UPDATE_MARKER",
            format!("cannot record the update resume state: {error}"),
        )
    })?;

    // Stop every supervisor, not just the active handle: Windows locks the
    // sidecar executable while any child is alive.
    let supervisors = {
        let mut supervisors = lock(&state.supervisors);
        supervisors
            .drain()
            .map(|(_, supervisor)| supervisor)
            .collect::<Vec<_>>()
    };
    for supervisor in &supervisors {
        supervisor.kill(DEFAULT_GRACE_MS);
    }
    state.setup.shutdown();

    // Verify the stops actually reaped each child before the installer runs.
    // The marker is already written, so the JS recovery hook can restart the
    // worker (or leave the marker for the next launch) when this fails.
    if supervisors
        .iter()
        .any(|supervisor| supervisor.control_status().pid.is_some())
    {
        return Err(CoreError::new(
            "UPDATE_STOP_FAILED",
            "The worker could not be stopped cleanly for this update.",
        ));
    }

    Ok(PrepareForUpdateResult { was_running })
}

/// `takeUpdateResumeMarker()` → consume the pre-install marker once.
#[allow(non_snake_case)]
#[tauri::command]
fn takeUpdateResumeMarker(state: State<'_, AppState>) -> Result<bool, CoreError> {
    take_update_resume_marker(&state.data_dir).map_err(|error| {
        CoreError::new(
            "UPDATE_MARKER",
            format!("cannot read the update resume state: {error}"),
        )
    })
}

#[cfg(debug_assertions)]
fn default_launch() -> Result<(PathBuf, Vec<String>, Option<PathBuf>), CoreError> {
    let worker = find_worker_dir().ok_or_else(|| {
        CoreError::new(
            "SIDECAR_NOT_FOUND",
            "cannot locate apps/worker from the current directory; run `pnpm tauri dev` from apps/worker-ui",
        )
    })?;
    // `--import tsx` resolves from the sidecar package, so the dev sidecar runs
    // the same TypeScript entrypoint as `pnpm --filter @easyai/worker start`.
    Ok((
        PathBuf::from("node"),
        vec![
            "--import".to_string(),
            "tsx".to_string(),
            "src/index.ts".to_string(),
        ],
        Some(worker),
    ))
}

#[cfg(not(debug_assertions))]
fn default_launch() -> Result<(PathBuf, Vec<String>, Option<PathBuf>), CoreError> {
    let exe = std::env::current_exe().map_err(|error| {
        CoreError::new(
            "SIDECAR_NOT_FOUND",
            format!("cannot locate app exe: {error}"),
        )
    })?;
    let dir = exe
        .parent()
        .ok_or_else(|| CoreError::new("SIDECAR_NOT_FOUND", "app exe has no directory"))?
        .to_path_buf();
    // Tauri strips the target triple when bundling `externalBin`. macOS gets
    // `Contents/MacOS/easyai-worker` (no extension); Windows gets
    // `easyai-worker.exe`. Older/Windows triple-named copies remain fallbacks.
    for name in [
        "easyai-worker",
        "easyai-worker-x86_64-pc-windows-msvc.exe",
        "easyai-worker.exe",
    ] {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Ok((candidate, Vec::new(), None));
        }
    }
    Err(CoreError::new(
        "SIDECAR_NOT_FOUND",
        format!("bundled sidecar missing next to {}", dir.display()),
    ))
}

/// Dev/test override wins over the build-mode default.
fn resolve_launch() -> Result<(PathBuf, Vec<String>, Option<PathBuf>), CoreError> {
    if let Ok(binary) = std::env::var("EASYAI_SIDECAR_BIN") {
        let binary = binary.trim();
        if !binary.is_empty() {
            return Ok((PathBuf::from(binary), Vec::new(), None));
        }
    }
    default_launch()
}

#[cfg(debug_assertions)]
fn find_worker_dir() -> Option<PathBuf> {
    let mut dir = std::env::current_dir().ok()?;
    loop {
        let candidate = dir.join("apps").join("worker");
        if candidate.join("src").join("index.ts").is_file() {
            return Some(candidate);
        }
        if !dir.pop() {
            return None;
        }
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn with_last_supervisor(app: &AppHandle, action: impl FnOnce(&Arc<Supervisor>)) {
    let state = app.state::<AppState>();
    if let Some(supervisor) = supervisor_for(&state, None) {
        action(&supervisor);
    }
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        "show" => show_main_window(app),
        "pause" => with_last_supervisor(app, |supervisor| supervisor.pause(DEFAULT_GRACE_MS)),
        "resume" => with_last_supervisor(app, |supervisor| {
            let _ = supervisor.resume();
        }),
        "quit" => {
            with_last_supervisor(app, |supervisor| supervisor.kill(DEFAULT_GRACE_MS));
            app.exit(0);
        }
        _ => {}
    }
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", "Pause", true, None::<&str>)?;
    let resume = MenuItem::with_id(app, "resume", "Resume", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &pause, &resume, &quit])?;

    let mut tray = TrayIconBuilder::with_id("easyai-worker")
        .tooltip("KONX Worker")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_menu_event(app, event.id.as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let resolution = resolve_data_dir();
    if let Some(warning) = &resolution.warning {
        // The UI shows this too; the log makes headless launches diagnosable.
        eprintln!("[konx] {warning}");
    }
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(AppState::new(resolution))
        .invoke_handler(tauri::generate_handler![
            spawnSidecar,
            killSidecar,
            sidecarStatus,
            pauseSidecar,
            resumeSidecar,
            revokeWorker,
            requestEnrollToken,
            workerChat,
            coreStatus,
            dataDir,
            dataDirStatus,
            readRecoveryCode,
            loadPolicy,
            savePolicy,
            checkWorkerSetup,
            startWorkerSetup,
            workerSetupStatus,
            cancelWorkerSetup,
            readLogTail,
            prepareForUpdate,
            takeUpdateResumeMarker
        ])
        .setup(|app| {
            let state = app.state::<AppState>();
            if let Err(error) = ensure_layout(&state.data_dir) {
                eprintln!("[konx] cannot create data dir: {error}");
            }
            build_tray(app)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building KONX Worker");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            // Never leave the inference process behind when the shell exits.
            let state = app_handle.state::<AppState>();
            let supervisors = lock(&state.supervisors)
                .values()
                .cloned()
                .collect::<Vec<_>>();
            for supervisor in supervisors {
                supervisor.kill(DEFAULT_GRACE_MS);
            }
            state.setup.shutdown();
        }
    });
}
