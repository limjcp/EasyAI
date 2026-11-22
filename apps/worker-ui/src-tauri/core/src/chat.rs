//! Free worker-chat proxy types (worker-chat design, Task 2).
//!
//! The desktop core owns the sidecar launch token and posts `POST /chat` on
//! loopback; the sidecar owns the worker session and calls the control plane.
//! Nothing here exposes the launch token, the sidecar port, or the session to
//! the webview: the Tauri command returns only the assistant text and the
//! worker's remaining daily allowance.
//!
//! Error mapping is intentionally small: the sidecar already maps upstream
//! failures to a handful of local statuses/codes, and the webview only needs
//! enough to show honest copy (no session, daily limit, unavailable, failed).

use serde::{Deserialize, Serialize};
use std::fmt;

/// Bounds mirrored from the server contract. The sidecar enforces them too;
/// checking here fails a malformed webview request before any local call.
pub const CHAT_MAX_MESSAGES: usize = 32;
/// Per-message content cap (server: 8,000 characters).
pub const CHAT_MAX_CONTENT_CHARS: usize = 8_000;
/// Budget for the whole proxy call. The sidecar's own chat timeout is 180 s;
/// the extra margin lets it answer with a typed error instead of the core
/// giving up while the sidecar is still inside its budget.
pub const CHAT_TIMEOUT_MS: u64 = 185_000;

/// One turn of the in-memory chat transcript. No system role in v1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerChatMessage {
    pub role: String,
    pub content: String,
}

/// What the webview receives. Only these three fields leave the sidecar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerChatResult {
    /// Assistant text; the sidecar refuses an empty reply upstream.
    pub output: String,
    /// Messages left in today's UTC allowance.
    pub remaining: u64,
    /// The worker's daily allowance (10 by default).
    pub limit: u64,
}

/// Why a chat request failed. `Display` is the sentence the UI shows; `code`
/// is the stable machine code the Chat screen branches on.
///
/// The upstream `{error:{code,message}}` pair is preserved for 429/503/504 so
/// the UI can distinguish "daily limit reached" from "no capacity" instead of
/// showing one generic failure. The message is the control plane's own copy;
/// it never contains prompt or reply text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatError {
    code: String,
    message: String,
}

impl ChatError {
    #[must_use]
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    /// Stable machine code for the UI.
    #[must_use]
    pub fn code(&self) -> &str {
        &self.code
    }

    /// The user-facing copy for a local 503 before any server call.
    #[must_use]
    pub fn no_session() -> Self {
        Self::new("NO_SESSION", "Start the worker first.")
    }

    #[must_use]
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new("WORKER_CHAT_UNAVAILABLE", message)
    }

    #[must_use]
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("WORKER_CHAT_INVALID", message)
    }

    #[must_use]
    pub fn failed(message: impl Into<String>) -> Self {
        Self::new("CHAT_FAILED", message)
    }

    /// Maps the sidecar's `{ error: { code, message } }` answer.
    ///
    /// A known status is forwarded with the sidecar's code and the control
    /// plane's sentence; only an unrecognised status becomes 502
    /// `CHAT_FAILED`. The body is response metadata (never prompt/reply text),
    /// and the message is bounded before it reaches the webview.
    #[must_use]
    pub(crate) fn from_sidecar(status: u16, body: &[u8]) -> Self {
        let envelope = serde_json::from_slice::<ErrorEnvelope>(body).ok();
        let code = envelope
            .as_ref()
            .and_then(|value| value.error.code.as_deref())
            .and_then(safe_code);
        let message = envelope
            .as_ref()
            .and_then(|value| value.error.message.as_deref())
            .and_then(safe_message);

        match status {
            429 => Self::new(
                code.unwrap_or("WORKER_CHAT_LIMIT_REACHED"),
                message.unwrap_or("Today's free messages are used up. It resets at midnight UTC."),
            ),
            503 => {
                let code = code.unwrap_or("WORKER_CHAT_UNAVAILABLE");
                let fallback = if code == "NO_SESSION" {
                    "Start the worker first."
                } else {
                    "No worker is available to answer right now. Try again in a moment."
                };
                Self::new(code, message.unwrap_or(fallback))
            }
            504 => Self::new(
                code.unwrap_or("STAGE_TIMEOUT"),
                message.unwrap_or("The reply took too long. Try again in a moment."),
            ),
            400 | 413 => Self::new(
                code.unwrap_or("VALIDATION_FAILED"),
                message.unwrap_or(
                    "That message could not be sent. Start a new chat and try again.",
                ),
            ),
            401 | 403 => Self::new(
                code.unwrap_or("UNAUTHORIZED"),
                message.unwrap_or(
                    "This worker's session is not valid. Restart the worker and try again.",
                ),
            ),
            500 | 502 => Self::new(
                code.unwrap_or("CHAT_FAILED"),
                message.unwrap_or("The reply failed. Try again in a moment."),
            ),
            _ => Self::failed("The reply failed. Try again in a moment."),
        }
    }
}

impl fmt::Display for ChatError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ChatError {}

#[derive(Deserialize)]
struct ErrorEnvelope {
    error: ErrorBody,
}

#[derive(Deserialize)]
struct ErrorBody {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

/// Accepts only the sidecar's safe error-code shape (no arbitrary text).
fn safe_code(value: &str) -> Option<&str> {
    let valid = !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_');
    valid.then_some(value)
}

/// Bounded, control-character-free human copy.
fn safe_message(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    let valid = !trimmed.is_empty()
        && trimmed.chars().count() <= 300
        && !trimmed.chars().any(|character| character.is_control());
    valid.then_some(trimmed)
}

/// Validates a transcript before it leaves the app. Mirrors the server's
/// bounds so a bad request gets a local, typed error.
pub fn validate_messages(messages: &[WorkerChatMessage]) -> Result<(), ChatError> {
    if messages.is_empty() {
        return Err(ChatError::invalid("Type a message before sending."));
    }
    if messages.len() > CHAT_MAX_MESSAGES {
        return Err(ChatError::invalid(
            "That conversation is too long. Start a new chat.",
        ));
    }
    for message in messages {
        if message.role != "user" && message.role != "assistant" {
            return Err(ChatError::invalid(
                "That message could not be sent. Start a new chat and try again.",
            ));
        }
        let length = message.content.chars().count();
        if length == 0 {
            return Err(ChatError::invalid("Type a message before sending."));
        }
        if length > CHAT_MAX_CONTENT_CHARS {
            return Err(ChatError::invalid(
                "That message is too long. Start a new chat and try again.",
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(role: &str, content: &str) -> WorkerChatMessage {
        WorkerChatMessage {
            role: role.to_string(),
            content: content.to_string(),
        }
    }

    #[test]
    fn result_serializes_camel_case_for_the_webview() {
        let value = serde_json::to_value(WorkerChatResult {
            output: "hello".to_string(),
            remaining: 9,
            limit: 10,
        })
        .unwrap();
        assert_eq!(value["output"], "hello");
        assert_eq!(value["remaining"], 9);
        assert_eq!(value["limit"], 10);
        assert_eq!(value.as_object().unwrap().len(), 3);
    }

    #[test]
    fn message_deserializes_from_the_webview_shape() {
        let parsed: WorkerChatMessage =
            serde_json::from_str(r#"{"role":"user","content":"hi"}"#).unwrap();
        assert_eq!(parsed, message("user", "hi"));
    }

    #[test]
    fn validation_rejects_empty_messages_and_unknown_roles() {
        assert_eq!(
            validate_messages(&[]).unwrap_err().code(),
            "WORKER_CHAT_INVALID"
        );
        assert!(validate_messages(&[message("system", "x")]).is_err());
        assert!(validate_messages(&[message("user", "")]).is_err());
        assert!(validate_messages(&[message("user", "hello")]).is_ok());
    }

    #[test]
    fn validation_caps_the_transcript() {
        let too_many: Vec<WorkerChatMessage> = (0..=CHAT_MAX_MESSAGES)
            .map(|_| message("user", "hi"))
            .collect();
        assert!(validate_messages(&too_many).is_err());

        let too_long = vec![message("user", &"x".repeat(CHAT_MAX_CONTENT_CHARS + 1))];
        assert!(validate_messages(&too_long).is_err());
    }

    #[test]
    fn sidecar_errors_have_stable_codes_and_honest_copy() {
        let cases: [(u16, &str, &str); 5] = [
            (
                401,
                r#"{"error":{"code":"UNAUTHORIZED","message":"session expired"}}"#,
                "UNAUTHORIZED",
            ),
            (
                429,
                r#"{"error":{"code":"WORKER_CHAT_LIMIT_REACHED","message":"Today's free messages are used up. It resets at midnight UTC."}}"#,
                "WORKER_CHAT_LIMIT_REACHED",
            ),
            (503, r#"{"error":{"code":"NO_SESSION"}}"#, "NO_SESSION"),
            (
                503,
                r#"{"error":{"code":"NO_CAPACITY","message":"No contributor is online right now."}}"#,
                "NO_CAPACITY",
            ),
            (
                400,
                r#"{"error":{"code":"VALIDATION_FAILED"}}"#,
                "VALIDATION_FAILED",
            ),
        ];

        for (status, body, code) in cases {
            let error = ChatError::from_sidecar(status, body.as_bytes());
            assert_eq!(error.code(), code, "{status} {body}");
        }
    }

    #[test]
    fn sidecar_messages_are_forwarded_for_limit_and_capacity() {
        let limit = ChatError::from_sidecar(
            429,
            br#"{"error":{"code":"WORKER_CHAT_LIMIT_REACHED","message":"Daily limit reached."}}"#,
        );
        assert_eq!(limit.code(), "WORKER_CHAT_LIMIT_REACHED");
        assert_eq!(limit.to_string(), "Daily limit reached.");

        let capacity = ChatError::from_sidecar(
            503,
            br#"{"error":{"code":"NO_CAPACITY","message":"No contributor is online right now."}}"#,
        );
        assert_eq!(capacity.code(), "NO_CAPACITY");
        assert_eq!(capacity.to_string(), "No contributor is online right now.");

        // A missing message keeps honest local copy.
        let offline = ChatError::from_sidecar(503, br#"{"error":{"code":"WORKER_NOT_ONLINE"}}"#);
        assert_eq!(offline.code(), "WORKER_NOT_ONLINE");
        assert!(offline.to_string().contains("No worker is available"), "{offline}");
    }

    #[test]
    fn unknown_failures_collapse_to_chat_failed() {
        let error = ChatError::from_sidecar(500, b"not json at all");
        assert_eq!(error.code(), "CHAT_FAILED");
        assert!(error.to_string().contains("reply failed"), "{error}");
    }

    #[test]
    fn error_copy_never_echoes_the_body() {
        let body = r#"{"error":{"code":"CHAT_FAILED"},"leak":"prompt text"}"#;
        let error = ChatError::from_sidecar(502, body.as_bytes());
        assert_eq!(error.code(), "CHAT_FAILED");
        assert!(!error.to_string().contains("prompt text"), "{error}");
    }

    #[test]
    fn an_unsafe_message_is_dropped_in_favour_of_local_copy() {
        let body = r#"{"error":{"code":"NO_CAPACITY","message":"line\nbreak"}}"#;
        let error = ChatError::from_sidecar(503, body.as_bytes());
        assert_eq!(error.code(), "NO_CAPACITY");
        assert!(!error.to_string().contains('\n'), "{error}");
        assert!(error.to_string().contains("No worker is available"), "{error}");

        let long = format!(
            r#"{{"error":{{"code":"NO_CAPACITY","message":"{}"}}}}"#,
            "x".repeat(400)
        );
        let error = ChatError::from_sidecar(503, long.as_bytes());
        assert!(error.to_string().contains("No worker is available"), "{error}");
    }
}
