//! Status types exchanged with the sidecar (Task 3 protocol, frozen) and with
//! the UI (Task 5).

use serde::{Deserialize, Serialize};

/// One credit-ledger entry in the contributor wallet view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletEvent {
    pub id: String,
    /// `job_reward` or `uptime_bonus`.
    pub kind: String,
    pub amount_units: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_key: Option<String>,
    pub created_at: String,
}

/// Read-only contributor wallet snapshot (`GET /v1/worker/wallet`), forwarded
/// verbatim from the sidecar. Internal credits only: non-spendable and beta by
/// definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletSnapshot {
    pub currency: String,
    pub spendable: bool,
    pub beta: bool,
    pub balance_units: i64,
    pub today_earned_units: i64,
    pub lifetime_earned_units: i64,
    pub recent: Vec<WalletEvent>,
}

/// The sidecar's `GET /status` payload (Task 3). Optional fields are omitted
/// on the wire, so they default to `None` here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarStatus {
    /// `IDLE`, `RESERVED`, `LOADING`, or `EXECUTING`.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub jobs_completed: u64,
    pub tokens_produced: u64,
    pub uptime_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wallet: Option<WalletSnapshot>,
}

/// What the UI polls. `state` is uppercase and always present; counters are
/// `0` when the sidecar cannot answer, and `restarts`/`lastError` describe the
/// supervisor rather than the sidecar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusView {
    /// `DOWN`, `STARTING`, `PAUSED`, `ERROR`, or a Task 3 sidecar state.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub jobs_completed: u64,
    pub tokens_produced: u64,
    pub uptime_ms: u64,
    /// Completed restarts since the last stable run.
    pub restarts: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// Present only when the live sidecar reported a wallet; omitted otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wallet: Option<WalletSnapshot>,
}

impl StatusView {
    /// `{ state: "DOWN" }` plus supervisor counters — the shape the UI shows
    /// once the sidecar is stopped.
    #[must_use]
    pub fn down(restarts: u32, last_error: Option<String>) -> Self {
        Self {
            state: "DOWN".to_string(),
            job_id: None,
            model: None,
            jobs_completed: 0,
            tokens_produced: 0,
            uptime_ms: 0,
            restarts,
            last_error,
            wallet: None,
        }
    }

    /// A supervisor state that is not served by the sidecar itself
    /// (`STARTING`, `PAUSED`, `ERROR`).
    #[must_use]
    pub fn lifecycle(state: &str, restarts: u32, last_error: Option<String>) -> Self {
        Self {
            state: state.to_string(),
            ..Self::down(restarts, last_error)
        }
    }

    /// Lifts a live sidecar snapshot into the UI view.
    #[must_use]
    pub fn from_sidecar(status: SidecarStatus, restarts: u32) -> Self {
        Self {
            state: status.state,
            job_id: status.job_id,
            model: status.model,
            jobs_completed: status.jobs_completed,
            tokens_produced: status.tokens_produced,
            uptime_ms: status.uptime_ms,
            restarts,
            last_error: None,
            wallet: status.wallet,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn down_serializes_the_frozen_states() {
        let value = serde_json::to_value(StatusView::down(0, None)).unwrap();
        assert_eq!(value["state"], "DOWN");
        assert_eq!(value["jobsCompleted"], 0);
    }

    #[test]
    fn sidecar_status_round_trips_task_3_wire_shape() {
        let wire = r#"{"state":"EXECUTING","jobId":"job-1","model":"lfm3","jobsCompleted":2,"tokensProduced":9,"uptimeMs":1234}"#;
        let status: SidecarStatus = serde_json::from_str(wire).unwrap();
        assert_eq!(status.state, "EXECUTING");
        assert_eq!(status.job_id.as_deref(), Some("job-1"));

        let view = StatusView::from_sidecar(status, 1);
        let value = serde_json::to_value(view).unwrap();
        assert_eq!(value["state"], "EXECUTING");
        assert_eq!(value["jobId"], "job-1");
        assert_eq!(value["tokensProduced"], 9);
        assert_eq!(value["restarts"], 1);
        assert!(value.get("lastError").is_none());
    }

    #[test]
    fn omitted_optional_fields_parse() {
        let wire = r#"{"state":"IDLE","jobsCompleted":0,"tokensProduced":0,"uptimeMs":5}"#;
        let status: SidecarStatus = serde_json::from_str(wire).unwrap();
        assert!(status.job_id.is_none());
        assert!(status.model.is_none());
        assert!(status.wallet.is_none());
    }

    #[test]
    fn forwards_wallet_from_sidecar() {
        let status: SidecarStatus = serde_json::from_value(serde_json::json!({
            "state": "IDLE",
            "jobsCompleted": 1,
            "tokensProduced": 12,
            "uptimeMs": 1000,
            "wallet": {
                "currency": "credits",
                "spendable": false,
                "beta": true,
                "balanceUnits": 12,
                "todayEarnedUnits": 12,
                "lifetimeEarnedUnits": 12,
                "recent": [{
                    "id": "t1",
                    "kind": "job_reward",
                    "amountUnits": 12,
                    "jobId": "j1",
                    "modelKey": "lfm3",
                    "createdAt": "2026-11-21T12:00:00.000Z"
                }]
            }
        }))
        .unwrap();
        let view = StatusView::from_sidecar(status, 0);
        assert_eq!(view.wallet.unwrap().balance_units, 12);
    }

    #[test]
    fn wallet_serializes_camel_case_for_the_webview() {
        let status: SidecarStatus = serde_json::from_value(serde_json::json!({
            "state": "IDLE",
            "jobsCompleted": 0,
            "tokensProduced": 0,
            "uptimeMs": 5,
            "wallet": {
                "currency": "credits",
                "spendable": false,
                "beta": true,
                "balanceUnits": -3,
                "todayEarnedUnits": 0,
                "lifetimeEarnedUnits": 7,
                "recent": [{
                    "id": "t2",
                    "kind": "uptime_bonus",
                    "amountUnits": 7,
                    "createdAt": "2026-11-21T13:00:00.000Z"
                }]
            }
        }))
        .unwrap();
        let value = serde_json::to_value(StatusView::from_sidecar(status, 0)).unwrap();
        assert_eq!(value["wallet"]["balanceUnits"], -3);
        assert_eq!(value["wallet"]["todayEarnedUnits"], 0);
        assert_eq!(value["wallet"]["lifetimeEarnedUnits"], 7);
        assert_eq!(value["wallet"]["recent"][0]["amountUnits"], 7);
        assert_eq!(
            value["wallet"]["recent"][0]["createdAt"],
            "2026-11-21T13:00:00.000Z"
        );
        assert!(value["wallet"]["recent"][0].get("jobId").is_none());
        assert!(value["wallet"]["recent"][0].get("modelKey").is_none());
    }

    #[test]
    fn omitted_wallet_is_absent_from_the_view() {
        let status: SidecarStatus = serde_json::from_value(serde_json::json!({
            "state": "IDLE",
            "jobsCompleted": 0,
            "tokensProduced": 0,
            "uptimeMs": 5
        }))
        .unwrap();
        assert!(status.wallet.is_none());

        let value = serde_json::to_value(StatusView::from_sidecar(status, 0)).unwrap();
        assert!(value.get("wallet").is_none());
    }

    #[test]
    fn down_clears_wallet() {
        let view = StatusView::down(0, None);
        assert!(view.wallet.is_none());
    }
}
