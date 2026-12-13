//! In-app enrollment-token requests.
//!
//! The worker app asks the KONX server for a one-time enrollment token over
//! a native (non-WebView) request, so enrollment never shows a CORS error
//! and the user never has to copy a token by hand. The token is returned to
//! the caller for the single enroll spawn only: nothing here persists it,
//! logs it, or puts it in an error. Every error's `Display` is a fixed,
//! user-facing sentence and never includes the token or any response body.

use serde::Deserialize;
use std::fmt;
use std::time::Duration;

/// Budget for the token request, in milliseconds.
pub const ENROLL_TOKEN_TIMEOUT_MS: u64 = 15_000;

/// Budget for the token request.
pub const ENROLL_TOKEN_TIMEOUT: Duration = Duration::from_secs(15);

/// Why a token could not be obtained. `Display` is the sentence the UI
/// shows; it never contains the token or the response body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnrollTokenError {
    /// The server asked the caller to wait (HTTP 429).
    RateLimited,
    /// Enrollment is temporarily unavailable (HTTP 503).
    EnrollUnavailable,
    /// The request never reached the server (transport failure).
    Network,
    /// Anything else: an unexpected status or a malformed 201 body.
    BadResponse,
}

impl fmt::Display for EnrollTokenError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::RateLimited => {
                "Too many token requests from this address. Try again in about an hour."
            }
            Self::EnrollUnavailable => {
                "Enrollment is temporarily unavailable. Try again in a minute."
            }
            Self::Network => {
                "Could not reach the KONX server. Check the server address and your connection, then try again."
            }
            Self::BadResponse => "The server sent an unexpected response. Try again.",
        })
    }
}

impl std::error::Error for EnrollTokenError {}

impl EnrollTokenError {
    /// Stable machine code for the UI.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::RateLimited => "RATE_LIMITED",
            Self::EnrollUnavailable => "ENROLL_UNAVAILABLE",
            Self::Network => "NETWORK",
            Self::BadResponse => "BAD_RESPONSE",
        }
    }
}

/// The 201 body: a single-use token plus when it stops being accepted.
#[derive(Debug, Deserialize)]
struct EnrollTokenResponse {
    token: String,
    #[serde(rename = "expiresAt")]
    expires_at: String,
}

/// The token endpoint on the trimmed origin of `control_plane_url`, so a
/// trailing slash or a path on the configured address cannot misdirect the
/// request. `None` for anything that is not an absolute http(s) URL.
fn enroll_token_endpoint(control_plane_url: &str) -> Option<reqwest::Url> {
    let mut url = reqwest::Url::parse(control_plane_url.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return None;
    }
    url.set_path("/v1/worker/enroll-token");
    url.set_query(None);
    url.set_fragment(None);
    Some(url)
}

/// Requests a one-time enrollment token from the KONX server.
///
/// Only a 201 whose body carries a non-empty `enr_…` token and a parseable
/// `expiresAt` date string yields `Ok(token)`. The token is returned, never
/// stored; callers pass it to the enroll spawn once and discard it.
pub fn request_enroll_token(control_plane_url: &str) -> Result<String, EnrollTokenError> {
    let endpoint = enroll_token_endpoint(control_plane_url).ok_or(EnrollTokenError::BadResponse)?;
    let client = reqwest::blocking::Client::builder()
        .timeout(ENROLL_TOKEN_TIMEOUT)
        .user_agent(concat!("KONX-Worker/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| EnrollTokenError::BadResponse)?;

    let response = client
        .post(endpoint)
        .json(&serde_json::json!({}))
        .send()
        .map_err(|_| EnrollTokenError::Network)?;

    match response.status().as_u16() {
        201 => {
            let body = response.text().map_err(|_| EnrollTokenError::BadResponse)?;
            let parsed: EnrollTokenResponse =
                serde_json::from_str(&body).map_err(|_| EnrollTokenError::BadResponse)?;
            if !parsed.token.starts_with("enr_")
                || parsed.token.len() <= "enr_".len()
                || parsed.token.chars().any(char::is_whitespace)
                || !is_date_string(&parsed.expires_at)
            {
                return Err(EnrollTokenError::BadResponse);
            }
            Ok(parsed.token)
        }
        429 => Err(EnrollTokenError::RateLimited),
        503 => Err(EnrollTokenError::EnrollUnavailable),
        _ => Err(EnrollTokenError::BadResponse),
    }
}

/// True for an ISO-8601/RFC 3339 date string such as
/// `2026-12-13T12:00:00.000Z` (a bare `YYYY-MM-DD` counts too). The server
/// sends `expiresAt` from a JavaScript `Date`, so this accepts the shapes
/// that produces without pulling a date crate into the core just for this
/// check.
fn is_date_string(value: &str) -> bool {
    let value = value.trim();
    let bytes = value.as_bytes();
    if bytes.len() < 10 {
        return false;
    }
    let digits = |start: usize, len: usize| -> Option<u32> {
        let part = value.get(start..start + len)?;
        if !part.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    let (Some(year), Some(month), Some(day)) = (
        digits(0, 4),
        digits(5, 2),
        digits(8, 2),
    ) else {
        return false;
    };
    if bytes[4] != b'-' || bytes[7] != b'-' || !(1..=12).contains(&month) {
        return false;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_in_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ => {
            if leap {
                29
            } else {
                28
            }
        }
    };
    if day == 0 || day > days_in_month {
        return false;
    }
    if bytes.len() == 10 {
        return true;
    }
    if bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ' {
        return false;
    }
    let time = &value[11..];
    // Split off an optional `Z` or `±HH:MM` / `±HHMM` / `±HH` zone.
    let (clock, zone) = match time.find(['Z', 'z']) {
        Some(index) if index == time.len() - 1 => (&time[..index], None),
        _ => match time.rfind(['+', '-']) {
            Some(index) => (&time[..index], Some(&time[index + 1..])),
            None => (time, None),
        },
    };
    if let Some(zone) = zone {
        let zone_digits: String = zone.chars().filter(|c| *c != ':').collect();
        let valid_zone = matches!(zone_digits.len(), 2 | 4)
            && zone_digits.chars().all(|c| c.is_ascii_digit())
            && zone.chars().all(|c| c.is_ascii_digit() || c == ':');
        let zone_ok = valid_zone
            && zone_digits[..2].parse::<u32>().is_ok_and(|h| h <= 23)
            && (zone_digits.len() == 2
                || zone_digits[2..].parse::<u32>().is_ok_and(|m| m <= 59));
        if !zone_ok {
            return false;
        }
    }
    let mut parts = clock.split(':');
    let (Some(hour), Some(minute)) = (parts.next(), parts.next()) else {
        return false;
    };
    let valid_clock_part = |part: &str, digits: usize| {
        part.len() == digits && part.chars().all(|c| c.is_ascii_digit())
    };
    if !valid_clock_part(hour, 2) || !valid_clock_part(minute, 2) {
        return false;
    }
    let hour: u32 = hour.parse().unwrap_or(99);
    let minute: u32 = minute.parse().unwrap_or(99);
    if hour > 23 || minute > 59 {
        return false;
    }
    match parts.next() {
        None => parts.next().is_none(),
        Some(seconds) => {
            let (whole, fraction) = match seconds.split_once('.') {
                Some((whole, fraction)) => (whole, Some(fraction)),
                None => (seconds, None),
            };
            let valid_fraction = fraction
                .is_none_or(|f| !f.is_empty() && f.chars().all(|c| c.is_ascii_digit()));
            valid_clock_part(whole, 2)
                && valid_fraction
                && whole.parse::<u32>().is_ok_and(|s| s <= 60)
                && parts.next().is_none()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;
    use std::thread;

    /// Reads one request, waiting for its headers and body to arrive.
    fn read_request(stream: &mut std::net::TcpStream) -> String {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut raw = Vec::new();
        let mut buffer = [0u8; 4096];
        loop {
            match stream.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    raw.extend_from_slice(&buffer[..read]);
                    if request_complete(&raw) {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&raw).into_owned()
    }

    fn request_complete(raw: &[u8]) -> bool {
        let text = String::from_utf8_lossy(raw);
        let Some(header_end) = text.find("\r\n\r\n") else {
            return false;
        };
        let headers = text[..header_end].to_lowercase();
        let body_start = header_end + 4;
        if let Some(line) = headers
            .lines()
            .find(|line| line.starts_with("content-length:"))
        {
            let length = line
                .split(':')
                .nth(1)
                .and_then(|value| value.trim().parse::<usize>().ok())
                .unwrap_or(0);
            return text.len() >= body_start + length;
        }
        if headers.contains("transfer-encoding: chunked") {
            return text[body_start..].contains("0\r\n\r\n");
        }
        true
    }

    /// Single-request loopback stub: records the request, answers with the
    /// given status line and body.
    fn stub_server(status: &'static str, body: &str) -> (String, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("stub address").port();
        let body = body.to_string();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let request = read_request(&mut stream);
            let response = format!(
                "{status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream
                .write_all(response.as_bytes())
                .expect("write response");
            request
        });
        (format!("http://127.0.0.1:{port}"), handle)
    }

    #[test]
    fn success_201_returns_the_token_from_a_json_post_to_the_enroll_endpoint() {
        let (base, handle) = stub_server(
            "HTTP/1.1 201 Created",
            r#"{"token":"enr_test-token-123","expiresAt":"2099-01-01T00:00:00.000Z"}"#,
        );

        // A trailing slash on the configured address must not leak into the path.
        let token = request_enroll_token(&format!("{base}/")).expect("token request");

        assert_eq!(token, "enr_test-token-123");
        let request = handle.join().expect("stub thread");
        assert!(
            request.starts_with("POST /v1/worker/enroll-token HTTP/1.1\r\n"),
            "{request}"
        );
        let lower = request.to_lowercase();
        assert!(
            lower.contains("content-type: application/json"),
            "{request}"
        );
        assert!(request.contains("{}"), "empty JSON body: {request}");
    }

    #[test]
    fn too_many_requests_maps_to_the_rate_limited_message_without_leaking_the_body() {
        let (base, handle) = stub_server(
            "HTTP/1.1 429 Too Many Requests",
            r#"{"error":"slow down, enr_should-not-leak"}"#,
        );

        let error = request_enroll_token(&base).expect_err("429 must fail");

        let _ = handle.join().expect("stub thread");
        assert_eq!(error.code(), "RATE_LIMITED");
        assert_eq!(
            error.to_string(),
            "Too many token requests from this address. Try again in about an hour."
        );
        assert!(!error.to_string().contains("enr_"), "{error}");
    }

    #[test]
    fn unavailable_maps_to_the_enroll_unavailable_message() {
        let (base, handle) = stub_server(
            "HTTP/1.1 503 Service Unavailable",
            r#"{"error":"down, enr_should-not-leak"}"#,
        );

        let error = request_enroll_token(&base).expect_err("503 must fail");

        let _ = handle.join().expect("stub thread");
        assert_eq!(error.code(), "ENROLL_UNAVAILABLE");
        assert_eq!(
            error.to_string(),
            "Enrollment is temporarily unavailable. Try again in a minute."
        );
        assert!(!error.to_string().contains("enr_"), "{error}");
    }

    #[test]
    fn malformed_201_bodies_map_to_bad_response_without_leaking_a_token() {
        let cases = [
            "not json",
            r#"{"token":"enr_never-leaked-456"}"#,
            r#"{"token":"enr_never-leaked-456","expiresAt":"not-a-date"}"#,
            r#"{"token":"other_never-leaked-456","expiresAt":"2099-01-01T00:00:00.000Z"}"#,
            r#"{"expiresAt":"2099-01-01T00:00:00.000Z"}"#,
            r#"{"token":"","expiresAt":"2099-01-01T00:00:00.000Z"}"#,
        ];
        for body in cases {
            let (base, handle) = stub_server("HTTP/1.1 201 Created", body);

            let error = request_enroll_token(&base).expect_err("malformed 201 must fail");

            let _ = handle.join().expect("stub thread");
            assert_eq!(error.code(), "BAD_RESPONSE", "body: {body}");
            assert_eq!(
                error.to_string(),
                "The server sent an unexpected response. Try again.",
                "body: {body}"
            );
            assert!(
                !error.to_string().contains("never-leaked"),
                "body: {body}, error: {error}"
            );
        }
    }

    #[test]
    fn other_statuses_map_to_bad_response() {
        let (base, handle) = stub_server(
            "HTTP/1.1 500 Internal Server Error",
            r#"{"error":"enr_should-not-leak"}"#,
        );

        let error = request_enroll_token(&base).expect_err("500 must fail");

        let _ = handle.join().expect("stub thread");
        assert_eq!(error.code(), "BAD_RESPONSE");
        assert!(!error.to_string().contains("enr_"), "{error}");
    }

    #[test]
    fn unreachable_server_maps_to_the_network_message() {
        // Bind then drop a listener to get a port nothing is listening on.
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind probe");
            listener.local_addr().expect("probe address").port()
        };

        let error = request_enroll_token(&format!("http://127.0.0.1:{port}"))
            .expect_err("unreachable server must fail");

        assert_eq!(error.code(), "NETWORK");
        assert_eq!(
            error.to_string(),
            "Could not reach the KONX server. Check the server address and your connection, then try again."
        );
    }

    #[test]
    fn date_strings_are_checked_strictly() {
        assert!(is_date_string("2099-01-01T00:00:00.000Z"));
        assert!(is_date_string("2099-01-01T12:30:00+02:00"));
        assert!(is_date_string("2099-01-01"));
        assert!(!is_date_string("not-a-date"));
        assert!(!is_date_string("2099-13-01T00:00:00Z"));
        assert!(!is_date_string("2099-01-32T00:00:00Z"));
        assert!(!is_date_string(""));
    }
}
