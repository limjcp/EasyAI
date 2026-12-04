//! One-click worker setup for Windows and macOS.
//!
//! The user should only have to install KONX Worker. This module detects
//! whether Ollama and the LFM3 model are present, downloads the pinned Ollama
//! package when needed, verifies its SHA-256, installs it, starts the local
//! Ollama server, and pulls `lfm3:latest` while reporting progress.
//!
//! On Windows the pinned installer runs silently. On macOS the pinned
//! `ollama-darwin.tgz` is extracted into the app data directory, so setup does
//! not need an administrator password or an app install.
//!
//! The network and process work happens on a background thread. The Tauri shell
//! only reads a shared status snapshot, so the webview never blocks.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

/// Pinned Ollama release used by the one-click setup.
pub const OLLAMA_VERSION: &str = "0.40.16";
#[cfg(windows)]
pub const OLLAMA_SETUP_URL: &str =
    "https://github.com/ollama/ollama/releases/download/v0.40.16/OllamaSetup.exe";
#[cfg(windows)]
pub const OLLAMA_SETUP_SHA256: &str =
    "84db4f756ddc9e091142a85cdc0f7ae5db68bc9b3e075f114388b326f8ed912d";
#[cfg(windows)]
pub const OLLAMA_SETUP_BYTES: u64 = 1_857_663_944;
#[cfg(target_os = "macos")]
pub const OLLAMA_DARWIN_URL: &str =
    "https://github.com/ollama/ollama/releases/download/v0.40.16/ollama-darwin.tgz";
#[cfg(target_os = "macos")]
pub const OLLAMA_DARWIN_SHA256: &str =
    "a743717494315da7cd352982b805f6b992d4b4452ca117fd5fbf86c4ee46fca0";
#[cfg(target_os = "macos")]
pub const OLLAMA_DARWIN_BYTES: u64 = 186_116_182;
pub const OLLAMA_MODEL: &str = "lfm3:latest";
pub const OLLAMA_API: &str = "http://127.0.0.1:11434";

const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const PULL_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const SERVER_START_TIMEOUT: Duration = Duration::from_secs(45);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(180);
const CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SetupStatus {
    pub running: bool,
    /// `checking`, `required`, `downloading`, `verifying`, `installing`,
    /// `starting`, `pulling`, `ready`, `error`.
    pub phase: String,
    pub message: String,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub error: Option<String>,
    pub ollama_installed: bool,
    pub ollama_running: bool,
    pub model_installed: bool,
    pub ready: bool,
    pub ollama_path: Option<String>,
}

impl Default for SetupStatus {
    fn default() -> Self {
        Self {
            running: false,
            phase: "checking".to_string(),
            message: "Checking this computer…".to_string(),
            downloaded_bytes: None,
            total_bytes: None,
            error: None,
            ollama_installed: false,
            ollama_running: false,
            model_installed: false,
            ready: false,
            ollama_path: None,
        }
    }
}

#[derive(Debug, Clone)]
struct Detection {
    path: Option<PathBuf>,
    installed: bool,
    running: bool,
    model_installed: bool,
}

#[derive(Default)]
struct SetupShared {
    status: Mutex<SetupStatus>,
    cancel: AtomicBool,
    running: AtomicBool,
    child: Mutex<Option<Child>>,
}

/// Thread-safe setup handle stored by the Tauri shell.
#[derive(Clone, Default)]
pub struct SetupManager {
    shared: Arc<SetupShared>,
}

impl SetupManager {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn status(&self) -> SetupStatus {
        lock(&self.shared.status).clone()
    }

    /// Fast, synchronous detection used when the Setup screen opens.
    pub fn check(&self) -> SetupStatus {
        if self.shared.running.load(Ordering::SeqCst) {
            return self.status();
        }
        let detection = detect();
        let mut status = lock(&self.shared.status);
        apply_detection(&mut status, &detection);
        status.clone()
    }

    /// Starts setup on a background thread. Returns immediately.
    pub fn start(&self) -> Result<(), String> {
        if self.shared.running.swap(true, Ordering::SeqCst) {
            return Err("Setup is already running.".to_string());
        }
        self.shared.cancel.store(false, Ordering::SeqCst);
        {
            let mut status = lock(&self.shared.status);
            *status = SetupStatus {
                running: true,
                phase: "checking".to_string(),
                message: "Checking for Ollama…".to_string(),
                ..SetupStatus::default()
            };
        }

        let shared = Arc::clone(&self.shared);
        thread::Builder::new()
            .name("easyai-worker-setup".to_string())
            .spawn(move || {
                let result = run_setup(&shared);
                if let Err(message) = result {
                    let mut status = lock(&shared.status);
                    status.running = false;
                    status.phase = "error".to_string();
                    status.message = message.clone();
                    status.error = Some(message);
                }
                shared.running.store(false, Ordering::SeqCst);
            })
            .map_err(|error| {
                self.shared.running.store(false, Ordering::SeqCst);
                format!("Could not start the setup thread: {error}")
            })?;
        Ok(())
    }

    pub fn cancel(&self) {
        if self.shared.running.load(Ordering::SeqCst) {
            self.shared.cancel.store(true, Ordering::SeqCst);
            let mut status = lock(&self.shared.status);
            status.message = "Canceling setup…".to_string();
        }
    }

    /// Stops an Ollama server this app started itself. Called on app exit.
    pub fn shutdown(&self) {
        self.shared.cancel.store(true, Ordering::SeqCst);
        if let Some(mut child) = lock(&self.shared.child).take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn set_phase(shared: &SetupShared, phase: &str, message: impl Into<String>) {
    let mut status = lock(&shared.status);
    status.phase = phase.to_string();
    status.message = message.into();
    status.error = None;
}

fn check_cancel(shared: &SetupShared) -> Result<(), String> {
    if shared.cancel.load(Ordering::SeqCst) {
        Err("Setup was canceled.".to_string())
    } else {
        Ok(())
    }
}

fn apply_detection(status: &mut SetupStatus, detection: &Detection) {
    status.ollama_installed = detection.installed;
    status.ollama_running = detection.running;
    status.model_installed = detection.model_installed;
    status.ollama_path = detection
        .path
        .as_ref()
        .map(|path| path.display().to_string());
    if !detection.installed {
        status.phase = "required".to_string();
        status.message =
            "Ollama is not installed. KONX can install it and download the LFM3 model for you."
                .to_string();
    } else if !detection.running {
        status.phase = "required".to_string();
        status.message =
            "Ollama is installed but not running. Finish setup to start it and get the LFM3 model."
                .to_string();
    } else if !detection.model_installed {
        status.phase = "required".to_string();
        status.message =
            "Ollama is ready, but the LFM3 model is missing. Finish setup to download it."
                .to_string();
    } else {
        status.phase = "ready".to_string();
        status.message = "Ollama and the LFM3 model are ready on this computer.".to_string();
    }
    status.ready = detection.installed && detection.running && detection.model_installed;
}

fn detect() -> Detection {
    let path = find_ollama();
    let installed = path.is_some();
    let running = installed && ollama_server_running();
    let model_installed = running && model_present();
    Detection {
        path,
        installed,
        running,
        model_installed,
    }
}

fn find_ollama() -> Option<PathBuf> {
    let mut candidates = Vec::new();

    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local).join("Programs").join("Ollama"));
        }
        if let Some(program_files) = std::env::var_os("ProgramFiles") {
            candidates.push(PathBuf::from(program_files).join("Ollama"));
        }
        if let Some(program_files_x86) = std::env::var_os("ProgramFiles(x86)") {
            candidates.push(PathBuf::from(program_files_x86).join("Ollama"));
        }
    }

    #[cfg(target_os = "macos")]
    {
        candidates.push(managed_ollama_dir());
        if let Some(home) = std::env::var_os("HOME") {
            candidates.push(
                PathBuf::from(home)
                    .join("Applications")
                    .join("Ollama.app")
                    .join("Contents")
                    .join("Resources"),
            );
        }
        candidates.push(PathBuf::from("/Applications/Ollama.app/Contents/Resources"));
        candidates.push(PathBuf::from("/usr/local/bin"));
        candidates.push(PathBuf::from("/opt/homebrew/bin"));
    }

    for directory in candidates {
        let candidate = directory.join(ollama_exe_name());
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    let path = std::env::var_os("PATH")?;
    for directory in std::env::split_paths(&path) {
        let candidate = directory.join(ollama_exe_name());
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn ollama_exe_name() -> &'static str {
    if cfg!(windows) {
        "ollama.exe"
    } else {
        "ollama"
    }
}

#[cfg(target_os = "macos")]
fn managed_ollama_dir() -> PathBuf {
    crate::paths::data_dir()
        .join("ollama-bin")
        .join(OLLAMA_VERSION)
}

fn http_client(timeout: Duration) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(timeout)
        .user_agent(concat!("KONX-Worker/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| format!("Could not create the setup network client: {error}"))
}

fn ollama_server_running() -> bool {
    let Ok(client) = http_client(Duration::from_secs(2)) else {
        return false;
    };
    client
        .get(format!("{OLLAMA_API}/api/version"))
        .send()
        .map(|response| response.status().is_success())
        .unwrap_or(false)
}

fn model_present() -> bool {
    let Ok(client) = http_client(Duration::from_secs(3)) else {
        return false;
    };
    let Ok(response) = client.get(format!("{OLLAMA_API}/api/tags")).send() else {
        return false;
    };
    let Ok(body) = response.text() else {
        return false;
    };
    model_in_tags(&body, "lfm3")
}

/// True when `/api/tags` lists `lfm3` or a tagged variant such as `lfm3:latest`.
#[must_use]
pub fn model_in_tags(body: &str, model: &str) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    let Some(models) = value.get("models").and_then(serde_json::Value::as_array) else {
        return false;
    };
    models.iter().any(|entry| {
        entry
            .get("name")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|name| name == model || name.starts_with(&format!("{model}:")))
    })
}

/// Lowercase hex SHA-256 for a file, streamed so a 1.8 GB installer does not
/// have to fit in memory.
pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file =
        File::open(path).map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; CHUNK_BYTES];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex_lower(&hasher.finalize()))
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(text, "{byte:02x}");
    }
    text
}

fn run_setup(shared: &SetupShared) -> Result<(), String> {
    set_phase(shared, "checking", "Checking for Ollama…");
    let detection = detect();
    {
        let mut status = lock(&shared.status);
        apply_detection(&mut status, &detection);
    }
    check_cancel(shared)?;

    if !detection.installed {
        #[cfg(windows)]
        {
            let installer = download_installer(shared)?;
            check_cancel(shared)?;
            set_phase(
                shared,
                "verifying",
                "Verifying the Ollama installer checksum…",
            );
            let actual = sha256_file(&installer)?;
            if !actual.eq_ignore_ascii_case(OLLAMA_SETUP_SHA256) {
                return Err(format!(
                    "The Ollama installer checksum did not match. Expected {OLLAMA_SETUP_SHA256}, got {actual}."
                ));
            }
            check_cancel(shared)?;
            set_phase(shared, "installing", "Installing Ollama…");
            run_installer(&installer)?;
            wait_for_ollama(shared)?;
        }
        #[cfg(target_os = "macos")]
        {
            install_macos(shared)?;
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            return Err(
                "Automatic Ollama setup is available on Windows and macOS only. Install Ollama manually, then choose Check again."
                    .to_string(),
            );
        }
    }

    if !ollama_server_running() {
        set_phase(shared, "starting", "Starting the local Ollama server…");
        start_ollama(shared)?;
        wait_for_server(shared)?;
    }
    check_cancel(shared)?;

    if !model_present() {
        set_phase(shared, "pulling", "Downloading the LFM3 model…");
        pull_model(shared)?;
    }
    check_cancel(shared)?;

    if !model_present() {
        return Err("Ollama finished but the LFM3 model is still missing.".to_string());
    }

    let mut status = lock(&shared.status);
    status.running = false;
    status.phase = "ready".to_string();
    status.message = "Setup complete. Ollama and the LFM3 model are ready.".to_string();
    status.downloaded_bytes = None;
    status.total_bytes = None;
    status.error = None;
    status.ollama_installed = true;
    status.ollama_running = true;
    status.model_installed = true;
    status.ready = true;
    if let Some(path) = find_ollama() {
        status.ollama_path = Some(path.display().to_string());
    }
    Ok(())
}

#[cfg(windows)]
fn download_installer(shared: &SetupShared) -> Result<PathBuf, String> {
    let directory = std::env::temp_dir().join("easyai-worker-setup");
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create {}: {error}", directory.display()))?;
    let destination = directory.join(format!("OllamaSetup-{OLLAMA_VERSION}.exe"));

    if destination.is_file() {
        if let Ok(existing) = sha256_file(&destination) {
            if existing.eq_ignore_ascii_case(OLLAMA_SETUP_SHA256) {
                return Ok(destination);
            }
        }
        let _ = fs::remove_file(&destination);
    }

    set_phase(
        shared,
        "downloading",
        "Downloading Ollama (about 1.8 GB). Keep this window open…",
    );
    let client = http_client(DOWNLOAD_TIMEOUT)?;
    let mut response = client
        .get(OLLAMA_SETUP_URL)
        .send()
        .map_err(|error| format!("Could not download Ollama: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Could not download Ollama: the server returned HTTP {}.",
            response.status()
        ));
    }
    let total = response.content_length().or(Some(OLLAMA_SETUP_BYTES));
    {
        let mut status = lock(&shared.status);
        status.downloaded_bytes = Some(0);
        status.total_bytes = total;
    }

    let mut file = File::create(&destination)
        .map_err(|error| format!("Could not create {}: {error}", destination.display()))?;
    let mut downloaded = 0_u64;
    let mut buffer = [0_u8; CHUNK_BYTES];
    loop {
        check_cancel(shared)?;
        let read = response
            .read(&mut buffer)
            .map_err(|error| format!("Could not download Ollama: {error}"))?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read])
            .map_err(|error| format!("Could not write the Ollama installer: {error}"))?;
        downloaded += read as u64;
        let mut status = lock(&shared.status);
        status.downloaded_bytes = Some(downloaded);
    }
    file.flush()
        .map_err(|error| format!("Could not finish the Ollama installer: {error}"))?;
    Ok(destination)
}

#[cfg(windows)]
fn run_installer(path: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let status = Command::new(path)
        .args(["/VERYSILENT", "/NORESTART", "/SUPPRESSMSGBOXES"])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|error| format!("Could not run the Ollama installer: {error}"))?;
    if !status.success() {
        return Err(format!(
            "The Ollama installer exited with code {}.",
            status.code().unwrap_or(-1)
        ));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn download_macos_archive(shared: &SetupShared) -> Result<PathBuf, String> {
    let directory = std::env::temp_dir().join("easyai-worker-setup");
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create {}: {error}", directory.display()))?;
    let destination = directory.join(format!("ollama-darwin-{OLLAMA_VERSION}.tgz"));

    if destination.is_file() {
        if let Ok(existing) = sha256_file(&destination) {
            if existing.eq_ignore_ascii_case(OLLAMA_DARWIN_SHA256) {
                return Ok(destination);
            }
        }
        let _ = fs::remove_file(&destination);
    }

    set_phase(
        shared,
        "downloading",
        "Downloading Ollama (about 186 MB). Keep this window open…",
    );
    let client = http_client(DOWNLOAD_TIMEOUT)?;
    let mut response = client
        .get(OLLAMA_DARWIN_URL)
        .send()
        .map_err(|error| format!("Could not download Ollama: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Could not download Ollama: the server returned HTTP {}.",
            response.status()
        ));
    }
    let total = response.content_length().or(Some(OLLAMA_DARWIN_BYTES));
    {
        let mut status = lock(&shared.status);
        status.downloaded_bytes = Some(0);
        status.total_bytes = total;
    }

    let mut file = File::create(&destination)
        .map_err(|error| format!("Could not create {}: {error}", destination.display()))?;
    let mut downloaded = 0_u64;
    let mut buffer = [0_u8; CHUNK_BYTES];
    loop {
        check_cancel(shared)?;
        let read = response
            .read(&mut buffer)
            .map_err(|error| format!("Could not download Ollama: {error}"))?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read])
            .map_err(|error| format!("Could not write the Ollama download: {error}"))?;
        downloaded += read as u64;
        let mut status = lock(&shared.status);
        status.downloaded_bytes = Some(downloaded);
    }
    file.flush()
        .map_err(|error| format!("Could not finish the Ollama download: {error}"))?;
    Ok(destination)
}

#[cfg(target_os = "macos")]
fn install_macos(shared: &SetupShared) -> Result<(), String> {
    let archive = download_macos_archive(shared)?;
    check_cancel(shared)?;
    set_phase(
        shared,
        "verifying",
        "Verifying the Ollama download checksum…",
    );
    let actual = sha256_file(&archive)?;
    if !actual.eq_ignore_ascii_case(OLLAMA_DARWIN_SHA256) {
        return Err(format!(
            "The Ollama download checksum did not match. Expected {OLLAMA_DARWIN_SHA256}, got {actual}."
        ));
    }
    check_cancel(shared)?;
    set_phase(shared, "installing", "Installing Ollama…");

    let directory = managed_ollama_dir();
    if directory.exists() {
        fs::remove_dir_all(&directory)
            .map_err(|error| format!("Could not replace {}: {error}", directory.display()))?;
    }
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create {}: {error}", directory.display()))?;

    let archive_path = archive
        .to_str()
        .ok_or_else(|| "The Ollama download path is not valid UTF-8.".to_string())?;
    let target = directory
        .to_str()
        .ok_or_else(|| "The Ollama install path is not valid UTF-8.".to_string())?;
    let status = Command::new("tar")
        .args(["-xzf", archive_path, "-C", target])
        .status()
        .map_err(|error| format!("Could not unpack Ollama: {error}"))?;
    if !status.success() {
        return Err(format!(
            "Could not unpack Ollama: tar exited with code {}.",
            status.code().unwrap_or(-1)
        ));
    }

    let binary = directory.join("ollama");
    if !binary.is_file() {
        return Err("Ollama was unpacked, but its executable is missing.".to_string());
    }
    for name in ["ollama", "llama-server", "llama-quantize"] {
        let executable = directory.join(name);
        if executable.is_file() {
            set_executable(&executable)?;
        }
    }

    // The download is written by this app, so it normally has no quarantine
    // attribute. Clear one anyway in case the file was copied from elsewhere.
    let _ = Command::new("xattr")
        .args(["-dr", "com.apple.quarantine", target])
        .status();

    wait_for_ollama(shared)
}

#[cfg(target_os = "macos")]
fn set_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let metadata = fs::metadata(path)
        .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    let mut permissions = metadata.permissions();
    permissions.set_mode(permissions.mode() | 0o755);
    fs::set_permissions(path, permissions)
        .map_err(|error| format!("Could not make {} executable: {error}", path.display()))
}

fn wait_for_ollama(shared: &SetupShared) -> Result<(), String> {
    let deadline = Instant::now() + INSTALL_TIMEOUT;
    while Instant::now() < deadline {
        check_cancel(shared)?;
        if find_ollama().is_some() {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(500));
    }
    Err("Ollama was installed, but its executable could not be found. Restart the app and try Check again."
        .to_string())
}

#[cfg(windows)]
fn start_ollama(shared: &SetupShared) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let executable =
        find_ollama().ok_or_else(|| "ollama.exe was not found after installation.".to_string())?;
    let child = Command::new(executable)
        .arg("serve")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|error| format!("Could not start Ollama: {error}"))?;
    *lock(&shared.child) = Some(child);
    Ok(())
}

#[cfg(target_os = "macos")]
fn start_ollama(shared: &SetupShared) -> Result<(), String> {
    let executable = find_ollama()
        .ok_or_else(|| "The Ollama executable was not found after installation.".to_string())?;
    let directory = executable
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| managed_ollama_dir());
    let child = Command::new(executable)
        .arg("serve")
        .current_dir(directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("Could not start Ollama: {error}"))?;
    *lock(&shared.child) = Some(child);
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn start_ollama(_shared: &SetupShared) -> Result<(), String> {
    Err("Automatic Ollama setup is available on Windows and macOS only.".to_string())
}

fn wait_for_server(shared: &SetupShared) -> Result<(), String> {
    let deadline = Instant::now() + SERVER_START_TIMEOUT;
    while Instant::now() < deadline {
        check_cancel(shared)?;
        if ollama_server_running() {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(500));
    }
    Err(
        "Ollama did not start listening on 127.0.0.1:11434. Try again, or start Ollama manually."
            .to_string(),
    )
}

fn pull_model(shared: &SetupShared) -> Result<(), String> {
    let client = http_client(PULL_TIMEOUT)?;
    let response = client
        .post(format!("{OLLAMA_API}/api/pull"))
        .json(&serde_json::json!({ "name": OLLAMA_MODEL, "stream": true }))
        .send()
        .map_err(|error| format!("Could not ask Ollama to download LFM3: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Ollama refused the model download with HTTP {}.",
            response.status()
        ));
    }

    let mut reader = BufReader::new(response);
    let mut line = String::new();
    loop {
        check_cancel(shared)?;
        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|error| format!("Could not read Ollama download progress: {error}"))?;
        if read == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        if let Some(error) = value.get("error").and_then(serde_json::Value::as_str) {
            return Err(format!("Ollama could not download the model: {error}"));
        }
        let status_text = value
            .get("status")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Downloading the LFM3 model…");
        let completed = value.get("completed").and_then(serde_json::Value::as_u64);
        let total = value.get("total").and_then(serde_json::Value::as_u64);
        let mut status = lock(&shared.status);
        status.message = format!("{status_text}…");
        if completed.is_some() {
            status.downloaded_bytes = completed;
        }
        if total.is_some() {
            status.total_bytes = total;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_model_names_with_and_without_a_tag() {
        let tags = r#"{"models":[{"name":"other:latest"},{"name":"lfm3:latest"}]}"#;
        assert!(model_in_tags(tags, "lfm3"));
        let bare = r#"{"models":[{"name":"lfm3"}]}"#;
        assert!(model_in_tags(bare, "lfm3"));
        assert!(!model_in_tags(tags, "lfm2"));
        assert!(!model_in_tags("not json", "lfm3"));
    }

    #[test]
    fn sha256_file_matches_a_known_digest() {
        let path =
            std::env::temp_dir().join(format!("easyai-bootstrap-test-{}.txt", std::process::id()));
        {
            let mut file = File::create(&path).expect("create test file");
            file.write_all(b"easyai").expect("write test file");
        }
        let digest = sha256_file(&path).expect("hash test file");
        assert_eq!(
            digest,
            "9fe6325c75e97d94f76d85c74814dded38c82bd309974b0192a336b90799d9cf"
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn default_status_is_not_ready() {
        let status = SetupStatus::default();
        assert!(!status.ready);
        assert!(!status.running);
        assert_eq!(status.phase, "checking");
    }
}
