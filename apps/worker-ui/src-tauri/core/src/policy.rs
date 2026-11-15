//! `policy.json` — the frozen contributor-limit contract (native worker app,
//! Task 4).
//!
//! Field names are frozen for Task 5: `{ enabled, backend, ollamaModel,
//! ollamaHost, vramBudgetMiB, modelStorageQuotaBytes, idleOnlyMinutes,
//! activeHours?, autostart }`. Active hours are nested as
//! `{ start: "HH:MM", end: "HH:MM", days?: [1..7] }` with ISO weekdays
//! (1 = Monday, 7 = Sunday). A window whose start is later than its end crosses
//! midnight. `days` absent or empty means every day.
//!
//! Unknown fields are ignored so the file can gain UI-only keys without
//! breaking an older core; missing fields take documented defaults so a
//! half-written file can never enable contribution by accident (`enabled`
//! defaults to `false`).

use serde::{Deserialize, Serialize};
use std::fmt;

/// Default backend used when `policy.json` does not say otherwise. The
/// installer sets up Ollama and LFM3, so a fresh worker can contribute without
/// hand-editing configuration.
pub const DEFAULT_BACKEND: &str = "ollama";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Policy {
    /// Master switch. `false` means the core must not spawn the sidecar.
    pub enabled: bool,
    /// Worker backend: `canned`, `ollama`, `subprocess`, or `llamacpp`.
    pub backend: String,
    /// Ollama model tag; required by the sidecar when `backend` is `ollama`.
    pub ollama_model: Option<String>,
    /// Ollama origin; sidecar default is `http://localhost:11434`.
    pub ollama_host: Option<String>,
    /// Operator VRAM declaration in MiB; translated to `WORKER_VRAM_MB`.
    #[serde(rename = "vramBudgetMiB")]
    pub vram_budget_mib: u64,
    /// Model-cache quota in bytes; translated to `MODEL_CACHE_QUOTA_BYTES`.
    pub model_storage_quota_bytes: u64,
    /// Refuse to spawn unless the machine has been idle this many minutes.
    /// `0` (the default) disables the idle gate.
    pub idle_only_minutes: u32,
    /// Optional daily spawn window.
    pub active_hours: Option<ActiveHours>,
    /// Launch at login. The Tauri shell will own the OS registration (Slice E);
    /// the core stores the preference only.
    pub autostart: bool,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            enabled: false,
            backend: DEFAULT_BACKEND.to_string(),
            ollama_model: Some("lfm3".to_string()),
            ollama_host: Some("http://127.0.0.1:11434".to_string()),
            vram_budget_mib: 0,
            model_storage_quota_bytes: 0,
            idle_only_minutes: 0,
            active_hours: None,
            autostart: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ActiveHours {
    /// Local wall-clock start, `HH:MM`, inclusive.
    pub start: String,
    /// Local wall-clock end, `HH:MM`, exclusive. A value earlier than `start`
    /// means the window runs past midnight.
    pub end: String,
    /// ISO weekdays (1 = Monday .. 7 = Sunday). Absent or empty = every day.
    pub days: Option<Vec<u8>>,
}

impl ActiveHours {
    /// Validates the wall-clock strings and weekday numbers.
    pub fn compile(&self) -> Result<ActiveHoursWindow, PolicyError> {
        let start = parse_hhmm("activeHours.start", &self.start)?;
        let end = parse_hhmm("activeHours.end", &self.end)?;
        if start == end {
            return Err(PolicyError::new(
                "activeHours.start and activeHours.end must differ; omit activeHours to allow all day",
            ));
        }

        let days = match self.days.as_ref() {
            None => None,
            Some(days) if days.is_empty() => None,
            Some(days) => {
                let mut unique = Vec::with_capacity(days.len());
                for day in days {
                    if !(1..=7).contains(day) {
                        return Err(PolicyError::new(format!(
                            "activeHours.days values must be 1 (Monday) through 7 (Sunday); got {day}"
                        )));
                    }
                    if !unique.contains(day) {
                        unique.push(*day);
                    }
                }
                Some(unique)
            }
        };

        Ok(ActiveHoursWindow { start, end, days })
    }
}

/// A validated active-hours window in minutes since local midnight.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveHoursWindow {
    start: u16,
    end: u16,
    days: Option<Vec<u8>>,
}

impl ActiveHoursWindow {
    /// `weekday` is ISO (1 = Monday .. 7 = Sunday); `minute_of_day` is 0..1439.
    #[must_use]
    pub fn contains(&self, weekday: u8, minute_of_day: u16) -> bool {
        if let Some(days) = &self.days {
            if !days.contains(&weekday) {
                return false;
            }
        }
        if self.start < self.end {
            minute_of_day >= self.start && minute_of_day < self.end
        } else {
            // Overnight window, e.g. 22:00 → 06:00.
            minute_of_day >= self.start || minute_of_day < self.end
        }
    }
}

/// Local wall-clock sample used by the spawn gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalMoment {
    /// ISO weekday: 1 = Monday .. 7 = Sunday.
    pub weekday: u8,
    /// Minutes since local midnight (0..1439).
    pub minute_of_day: u16,
}

/// Why the core refuses to spawn. Mirrors the UI's STOPPED/ERROR reasons.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GateDecision {
    Allow,
    /// `policy.enabled` is false.
    Disabled,
    /// Outside the configured `activeHours` window.
    OutsideActiveHours,
    /// `idleOnlyMinutes` is set and the machine is not idle enough.
    NotIdle {
        idle_minutes: Option<u64>,
        required_minutes: u32,
    },
}

impl GateDecision {
    /// Human-readable explanation for logs and the UI.
    #[must_use]
    pub fn message(&self) -> String {
        match self {
            Self::Allow => "spawn allowed".to_string(),
            Self::Disabled => "contribution is disabled in policy.json".to_string(),
            Self::OutsideActiveHours => {
                "outside the active-hours window in policy.json".to_string()
            }
            Self::NotIdle {
                idle_minutes,
                required_minutes,
            } => match idle_minutes {
                Some(minutes) => format!(
                    "machine idle for {minutes} min; policy requires {required_minutes} min"
                ),
                None => format!(
                    "cannot determine machine idle time; policy requires {required_minutes} min idle"
                ),
            },
        }
    }
}

/// Applies the local spawn gate. `idle_ms` is `None` when the platform cannot
/// report idle time; the idle gate then fails closed instead of silently
/// ignoring the operator's limit.
#[must_use]
pub fn gate(policy: &Policy, now: LocalMoment, idle_ms: Option<u64>) -> GateDecision {
    if !policy.enabled {
        return GateDecision::Disabled;
    }

    if let Some(hours) = &policy.active_hours {
        // An invalid window in a hand-edited file fails closed.
        let Ok(window) = hours.compile() else {
            return GateDecision::OutsideActiveHours;
        };
        if !window.contains(now.weekday, now.minute_of_day) {
            return GateDecision::OutsideActiveHours;
        }
    }

    if policy.idle_only_minutes > 0 {
        let required_ms = u64::from(policy.idle_only_minutes).saturating_mul(60_000);
        match idle_ms {
            Some(idle) if idle >= required_ms => {}
            other => {
                return GateDecision::NotIdle {
                    idle_minutes: other.map(|ms| ms / 60_000),
                    required_minutes: policy.idle_only_minutes,
                }
            }
        }
    }

    GateDecision::Allow
}

fn parse_hhmm(field: &str, value: &str) -> Result<u16, PolicyError> {
    let mut parts = value.split(':');
    let (Some(hours), Some(minutes), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(PolicyError::new(format!(
            "{field} must be HH:MM; got {value:?}"
        )));
    };
    if hours.len() != 2 || minutes.len() != 2 {
        return Err(PolicyError::new(format!(
            "{field} must be HH:MM; got {value:?}"
        )));
    }
    let hours: u16 = hours
        .parse()
        .map_err(|_| PolicyError::new(format!("{field} has a non-numeric hour: {value:?}")))?;
    let minutes: u16 = minutes
        .parse()
        .map_err(|_| PolicyError::new(format!("{field} has a non-numeric minute: {value:?}")))?;
    if hours > 23 || minutes > 59 {
        return Err(PolicyError::new(format!(
            "{field} is not a valid time of day: {value:?}"
        )));
    }
    Ok(hours * 60 + minutes)
}

/// Policy read/validate failure. `Display` is the UI-safe sentence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyError {
    message: String,
}

impl PolicyError {
    #[must_use]
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for PolicyError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for PolicyError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_frozen_camel_case_field_names() {
        let json = r#"{
            "enabled": true,
            "backend": "ollama",
            "ollamaModel": "lfm3:latest",
            "ollamaHost": "http://127.0.0.1:11434",
            "vramBudgetMiB": 12000,
            "modelStorageQuotaBytes": 42949672960,
            "idleOnlyMinutes": 5,
            "activeHours": { "start": "22:00", "end": "06:00", "days": [1, 2, 3] },
            "autostart": true
        }"#;
        let policy: Policy = serde_json::from_str(json).expect("policy parses");
        assert!(policy.enabled);
        assert_eq!(policy.backend, "ollama");
        assert_eq!(policy.ollama_model.as_deref(), Some("lfm3:latest"));
        assert_eq!(
            policy.ollama_host.as_deref(),
            Some("http://127.0.0.1:11434")
        );
        assert_eq!(policy.vram_budget_mib, 12_000);
        assert_eq!(policy.model_storage_quota_bytes, 42_949_672_960);
        assert_eq!(policy.idle_only_minutes, 5);
        assert!(policy.autostart);
        let hours = policy.active_hours.as_ref().expect("active hours present");
        assert_eq!(hours.start, "22:00");
        assert_eq!(hours.end, "06:00");
        assert_eq!(hours.days, Some(vec![1, 2, 3]));

        // Round-trip keeps the frozen names (Task 5 writes this file).
        let value = serde_json::to_value(&policy).unwrap();
        for key in [
            "enabled",
            "backend",
            "ollamaModel",
            "ollamaHost",
            "vramBudgetMiB",
            "modelStorageQuotaBytes",
            "idleOnlyMinutes",
            "activeHours",
            "autostart",
        ] {
            assert!(value.get(key).is_some(), "missing frozen key {key}");
        }
    }

    #[test]
    fn missing_fields_default_off() {
        let policy: Policy = serde_json::from_str("{}").expect("empty policy parses");
        assert_eq!(policy, Policy::default());
        assert!(!policy.enabled);
        assert_eq!(policy.backend, DEFAULT_BACKEND);
    }

    #[test]
    fn unknown_fields_are_ignored() {
        let policy: Policy =
            serde_json::from_str(r#"{"enabled":true,"futureUiOnlyKey":42}"#).unwrap();
        assert!(policy.enabled);
    }

    #[test]
    fn active_hours_same_day_window() {
        let window = ActiveHours {
            start: "08:00".into(),
            end: "22:00".into(),
            days: None,
        }
        .compile()
        .unwrap();
        assert!(!window.contains(1, 7 * 60 + 59));
        assert!(window.contains(1, 8 * 60));
        assert!(window.contains(1, 21 * 60 + 59));
        assert!(!window.contains(1, 22 * 60));
    }

    #[test]
    fn active_hours_window_crosses_midnight() {
        let window = ActiveHours {
            start: "22:00".into(),
            end: "06:00".into(),
            days: None,
        }
        .compile()
        .unwrap();
        assert!(window.contains(6, 23 * 60));
        assert!(window.contains(7, 5 * 60 + 59));
        assert!(!window.contains(7, 6 * 60));
        assert!(!window.contains(7, 12 * 60));
    }

    #[test]
    fn active_hours_days_filter() {
        let window = ActiveHours {
            start: "00:01".into(),
            end: "23:59".into(),
            days: Some(vec![1, 7]),
        }
        .compile()
        .unwrap();
        assert!(window.contains(1, 12 * 60));
        assert!(window.contains(7, 12 * 60));
        assert!(!window.contains(2, 12 * 60));
    }

    #[test]
    fn rejects_malformed_windows() {
        for (start, end) in [
            ("08:00", "08:00"),
            ("8:00", "09:00"),
            ("24:00", "06:00"),
            ("08:60", "09:00"),
            ("nope", "09:00"),
        ] {
            let hours = ActiveHours {
                start: start.into(),
                end: end.into(),
                days: None,
            };
            assert!(hours.compile().is_err(), "{start}..{end} should fail");
        }
        let bad_day = ActiveHours {
            start: "08:00".into(),
            end: "09:00".into(),
            days: Some(vec![0]),
        };
        assert!(bad_day.compile().is_err());
    }

    #[test]
    fn gate_disabled_wins_before_everything_else() {
        let policy = Policy::default();
        assert_eq!(
            gate(
                &policy,
                LocalMoment {
                    weekday: 1,
                    minute_of_day: 0
                },
                Some(u64::MAX)
            ),
            GateDecision::Disabled
        );
    }

    #[test]
    fn gate_refuses_outside_active_hours() {
        let policy = Policy {
            enabled: true,
            active_hours: Some(ActiveHours {
                start: "09:00".into(),
                end: "17:00".into(),
                days: None,
            }),
            ..Policy::default()
        };
        assert_eq!(
            gate(
                &policy,
                LocalMoment {
                    weekday: 2,
                    minute_of_day: 8 * 60
                },
                None
            ),
            GateDecision::OutsideActiveHours
        );
        assert_eq!(
            gate(
                &policy,
                LocalMoment {
                    weekday: 2,
                    minute_of_day: 12 * 60
                },
                None
            ),
            GateDecision::Allow
        );
    }

    #[test]
    fn gate_fails_closed_on_invalid_active_hours() {
        let policy = Policy {
            enabled: true,
            active_hours: Some(ActiveHours {
                start: "99:99".into(),
                end: "06:00".into(),
                days: None,
            }),
            ..Policy::default()
        };
        assert_eq!(
            gate(
                &policy,
                LocalMoment {
                    weekday: 2,
                    minute_of_day: 12 * 60
                },
                None
            ),
            GateDecision::OutsideActiveHours
        );
    }

    #[test]
    fn gate_idle_only_needs_the_declared_idle_window() {
        let policy = Policy {
            enabled: true,
            idle_only_minutes: 5,
            ..Policy::default()
        };
        let now = LocalMoment {
            weekday: 3,
            minute_of_day: 10 * 60,
        };
        assert_eq!(
            gate(&policy, now, Some(4 * 60_000 + 59_000)),
            GateDecision::NotIdle {
                idle_minutes: Some(4),
                required_minutes: 5
            }
        );
        assert_eq!(gate(&policy, now, Some(5 * 60_000)), GateDecision::Allow);
        assert_eq!(
            gate(&policy, now, None),
            GateDecision::NotIdle {
                idle_minutes: None,
                required_minutes: 5
            }
        );
    }
}
