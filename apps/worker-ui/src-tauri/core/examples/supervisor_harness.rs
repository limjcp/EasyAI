//! Headless supervisor harness for the packaged e2e test (Task 6).
//!
//! The desktop app's real lifecycle code lives in `easyai-worker-core`. The e2e
//! needs to drive that exact code (spawn, status, pause, resume, kill, restart
//! with backoff) without a Tauri window, so this example exposes it over
//! newline-delimited JSON on stdin/stdout. It is a test tool: it is not part of
//! the app bundle (`cargo build --example`, never `tauri build`).
//!
//! Commands (one JSON object per line; one JSON reply per line):
//!
//! - `{"cmd":"spawn","program":"...","args":[],"cwd":null,"env":{},"dataDir":"...","maxRestarts":5,"backoffBaseMs":250,"backoffMaxMs":8000}` → `{ok,id}`
//! - `{"cmd":"status","id":"..."}` → `{ok,status:{...}}`
//! - `{"cmd":"control","id":"..."}` → `{ok,control:{...}}`
//! - `{"cmd":"pause","id":"...","graceMs":2000}` → `{ok}`
//! - `{"cmd":"resume","id":"..."}` → `{ok}` / `{ok:false,code,message}`
//! - `{"cmd":"kill","id":"...","graceMs":2000}` → `{ok}`
//! - `{"cmd":"shutdown"}` → kills every supervisor, replies `{ok}`, exits.
//!
//! Like `spawnSidecar` in the Tauri shell, `spawn` reads `policy.json` from the
//! data dir and passes it to the gate.

use easyai_worker_core::{
    read_policy, ControlStatus, PolicyError, SpawnError, StatusView, Supervisor, SupervisorOptions,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::Arc;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Command {
    cmd: String,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    program: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    #[serde(default)]
    data_dir: Option<String>,
    #[serde(default)]
    max_restarts: Option<u32>,
    #[serde(default)]
    backoff_base_ms: Option<u64>,
    #[serde(default)]
    backoff_max_ms: Option<u64>,
    #[serde(default)]
    grace_ms: Option<u64>,
}

fn supervisor<'a>(
    supervisors: &'a HashMap<String, Arc<Supervisor>>,
    id: &Option<String>,
) -> Result<&'a Arc<Supervisor>, Value> {
    let id = id.as_deref().unwrap_or_default();
    supervisors
        .get(id)
        .ok_or_else(|| json!({"ok": false, "code": "UNKNOWN_HANDLE", "message": id}))
}

fn spawn(
    supervisors: &mut HashMap<String, Arc<Supervisor>>,
    command: Command,
) -> Result<Value, Value> {
    let program = command
        .program
        .ok_or_else(|| json!({"ok": false, "code": "BAD_COMMAND", "message": "program required"}))?;
    let data_dir = command
        .data_dir
        .ok_or_else(|| json!({"ok": false, "code": "BAD_COMMAND", "message": "dataDir required"}))?;

    let policy = read_policy(std::path::Path::new(&data_dir)).map_err(|error: PolicyError| {
        json!({"ok": false, "code": "POLICY_INVALID", "message": error.to_string()})
    })?;

    let mut options = SupervisorOptions::new(program, data_dir);
    options.args = command.args;
    options.cwd = command.cwd.map(std::path::PathBuf::from);
    options.env = command.env;
    options.policy = policy;
    options.max_restarts = command.max_restarts.unwrap_or(5);
    options.backoff_base_ms = command.backoff_base_ms.unwrap_or(250);
    options.backoff_max_ms = command.backoff_max_ms.unwrap_or(250);
    options.idle = easyai_worker_core::IdleSource::Fixed(Some(u64::MAX / 2));

    let supervisor = Supervisor::spawn(options).map_err(|error: SpawnError| {
        json!({"ok": false, "code": error.code(), "message": error.to_string()})
    })?;
    let id = supervisor.id().to_string();
    supervisors.insert(id.clone(), supervisor);
    Ok(json!({"ok": true, "id": id}))
}

fn status_view(view: StatusView) -> Value {
    json!(view)
}

fn control_view(control: ControlStatus) -> Value {
    json!(control)
}

fn reply(value: Value) {
    let mut stdout = std::io::stdout();
    let _ = writeln!(stdout, "{value}");
    let _ = stdout.flush();
}

fn run() -> std::io::Result<()> {
    let mut supervisors: HashMap<String, Arc<Supervisor>> = HashMap::new();
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let command: Command = match serde_json::from_str(&line) {
            Ok(command) => command,
            Err(error) => {
                reply(json!({"ok": false, "code": "BAD_JSON", "message": error.to_string()}));
                continue;
            }
        };

        let response = match command.cmd.as_str() {
            "spawn" => spawn(&mut supervisors, command),
            "status" => supervisor(&supervisors, &command.id)
                .map(|supervisor| json!({"ok": true, "status": status_view(supervisor.status())})),
            "control" => supervisor(&supervisors, &command.id).map(|supervisor| {
                json!({"ok": true, "control": control_view(supervisor.control_status())})
            }),
            "pause" => supervisor(&supervisors, &command.id).map(|supervisor| {
                supervisor.pause(command.grace_ms.unwrap_or(2_000));
                json!({"ok": true})
            }),
            "resume" => supervisor(&supervisors, &command.id).and_then(|supervisor| {
                supervisor.resume().map_or_else(
                    |error| {
                        Err(json!({
                            "ok": false,
                            "code": error.code(),
                            "message": error.to_string()
                        }))
                    },
                    |()| Ok(json!({"ok": true})),
                )
            }),
            "kill" => supervisor(&supervisors, &command.id).map(|supervisor| {
                supervisor.kill(command.grace_ms.unwrap_or(2_000));
                json!({"ok": true})
            }),
            "shutdown" => {
                for supervisor in supervisors.values() {
                    supervisor.kill(2_000);
                }
                reply(json!({"ok": true}));
                return Ok(());
            }
            other => Err(json!({
                "ok": false,
                "code": "UNKNOWN_COMMAND",
                "message": other
            })),
        };

        reply(match response {
            Ok(value) => value,
            Err(error) => error,
        });
    }
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("[supervisor-harness] {error}");
        std::process::exit(1);
    }
}
