//! Minimal loopback HTTP client for `GET /status` (native worker app, Task 4).
//!
//! The only endpoint the core talks to is the sidecar's plain-HTTP listener on
//! `127.0.0.1` (Task 3). A tiny std-only client keeps the core dependency-free
//! and testable headless; no TLS, redirects, or proxies are involved because
//! the target is always loopback.

use crate::chat::{ChatError, WorkerChatMessage, WorkerChatResult};
use crate::status::SidecarStatus;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

/// Response body cap: a status payload is a few hundred bytes.
const MAX_BODY_BYTES: usize = 64 * 1024;

/// Loopback connect budget for chat. The sidecar is local; only the
/// completion itself needs the long timeout.
const CHAT_CONNECT_TIMEOUT_MS: u64 = 5_000;

/// Minimal request body: messages only. `maxTokens` is server-owned in v1.
#[derive(serde::Serialize)]
struct ChatRequest<'a> {
    messages: &'a [WorkerChatMessage],
}

/// Polls `GET /status` with `Authorization: Bearer <token>`.
///
/// Returns an error string (never the token) on connect, timeout, non-200, or
/// malformed JSON. Callers translate that to `STARTING`/`DOWN`.
pub fn get_status(port: u16, token: &str, timeout: Duration) -> Result<SidecarStatus, String> {
    if port == 0 {
        return Err("status port is not assigned yet".to_string());
    }
    if token.is_empty() {
        return Err("status token is empty".to_string());
    }

    let address = ("127.0.0.1", port)
        .to_socket_addrs()
        .map_err(|error| format!("cannot resolve 127.0.0.1:{port}: {error}"))?
        .next()
        .ok_or_else(|| format!("127.0.0.1:{port} did not resolve"))?;

    let mut stream = TcpStream::connect_timeout(&address, timeout)
        .map_err(|error| format!("status connect failed: {error}"))?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|error| format!("status read timeout not set: {error}"))?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|error| format!("status write timeout not set: {error}"))?;

    let request = format!(
        "GET /status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\nAccept: application/json\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("status request failed: {error}"))?;

    let mut raw = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let read = stream
            .read(&mut buffer)
            .map_err(|error| format!("status read failed: {error}"))?;
        if read == 0 {
            break;
        }
        raw.extend_from_slice(&buffer[..read]);
        if raw.len() > MAX_BODY_BYTES {
            return Err("status response exceeded 64 KiB".to_string());
        }
    }

    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| "status response has no header terminator".to_string())?;
    let (head, body) = raw.split_at(split + 4);
    let head = String::from_utf8_lossy(head);
    let status_line = head.lines().next().unwrap_or_default();
    let code = status_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| "status response has no status code".to_string())?;
    if code != "200" {
        return Err(format!("status endpoint answered HTTP {code}"));
    }

    let chunked = head.lines().any(|line| {
        line.to_ascii_lowercase().starts_with("transfer-encoding:")
            && line.to_ascii_lowercase().contains("chunked")
    });
    let body = if chunked {
        decode_chunked(body)?
    } else {
        body.to_vec()
    };

    serde_json::from_slice(&body).map_err(|error| format!("status JSON is invalid: {error}"))
}

/// Asks the sidecar to revoke this worker (`POST /revoke`, Task 3).
///
/// The sidecar calls `POST /v1/worker/revoke-self` with its in-memory session
/// token; the core never sees that token. A non-200 answer is surfaced with a
/// plain-language explanation so the UI can keep the credentials and show why.
pub fn post_revoke(port: u16, token: &str, timeout: Duration) -> Result<(), String> {
    if port == 0 {
        return Err("the worker is not running yet".to_string());
    }
    if token.is_empty() {
        return Err("the worker launch token is empty".to_string());
    }

    let address = ("127.0.0.1", port)
        .to_socket_addrs()
        .map_err(|error| format!("cannot resolve 127.0.0.1:{port}: {error}"))?
        .next()
        .ok_or_else(|| format!("127.0.0.1:{port} did not resolve"))?;

    let mut stream = TcpStream::connect_timeout(&address, timeout)
        .map_err(|error| format!("revoke connect failed: {error}"))?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|error| format!("revoke read timeout not set: {error}"))?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|error| format!("revoke write timeout not set: {error}"))?;

    let request = format!(
        "POST /revoke HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: 0\r\nConnection: close\r\nAccept: application/json\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("revoke request failed: {error}"))?;

    let mut raw = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let read = stream
            .read(&mut buffer)
            .map_err(|error| format!("revoke read failed: {error}"))?;
        if read == 0 {
            break;
        }
        raw.extend_from_slice(&buffer[..read]);
        if raw.len() > MAX_BODY_BYTES {
            return Err("revoke response exceeded 64 KiB".to_string());
        }
    }

    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| "revoke response has no header terminator".to_string())?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let status_line = head.lines().next().unwrap_or_default();
    let code = status_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| "revoke response has no status code".to_string())?;

    match code {
        "200" => Ok(()),
        "503" => Err(
            "the worker has no active server session; start it, then choose Revoke again"
                .to_string(),
        ),
        "401" | "403" => Err(
            "the worker could not authenticate to the server; it may already be revoked"
                .to_string(),
        ),
        "502" => Err(
            "the server did not confirm the revocation; this computer's saved credentials were kept. Check Diagnostics, then try again."
                .to_string(),
        ),
        other => Err(format!("the sidecar could not revoke this worker (HTTP {other})")),
    }
}

/// Proxies one free worker-chat completion through the sidecar's `POST /chat`.
///
/// The sidecar holds the worker session and the control-plane URL; the core
/// only sends the transcript and receives `{ output, remaining, limit }`.
/// Bearer-token and port handling stay private to this module.
pub fn post_chat(
    port: u16,
    token: &str,
    messages: &[WorkerChatMessage],
    timeout: Duration,
) -> Result<WorkerChatResult, ChatError> {
    if port == 0 || token.is_empty() {
        return Err(ChatError::no_session());
    }
    crate::chat::validate_messages(messages)?;

    let body = serde_json::to_vec(&ChatRequest { messages }).map_err(|error| {
        ChatError::failed(format!("could not encode the chat request: {error}"))
    })?;

    let address = ("127.0.0.1", port)
        .to_socket_addrs()
        .map_err(|error| ChatError::failed(format!("cannot resolve the worker endpoint: {error}")))?
        .next()
        .ok_or_else(|| ChatError::failed("the worker endpoint did not resolve".to_string()))?;

    let connect_timeout = Duration::from_millis(CHAT_CONNECT_TIMEOUT_MS).min(timeout);
    let mut stream = TcpStream::connect_timeout(&address, connect_timeout).map_err(|_| {
        ChatError::failed("The worker is not reachable. Restart it and try again.".to_string())
    })?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|error| ChatError::failed(format!("chat read timeout not set: {error}")))?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|error| ChatError::failed(format!("chat write timeout not set: {error}")))?;

    let head = format!(
        "POST /chat HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\nAccept: application/json\r\n\r\n",
        body.len()
    );
    stream
        .write_all(head.as_bytes())
        .and_then(|()| stream.write_all(&body))
        .map_err(|error| {
            ChatError::failed(format!("the chat request could not be sent: {error}"))
        })?;

    let mut raw = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let read = match stream.read(&mut buffer) {
            Ok(read) => read,
            // The sidecar writes the response and closes the loopback
            // connection. Some platforms surface that close as a reset
            // after the response has already arrived, so parse what we
            // have instead of discarding a complete reply.
            Err(error)
                if !raw.is_empty()
                    && matches!(
                        error.kind(),
                        std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
                    ) =>
            {
                break;
            }
            Err(error) => {
                return Err(ChatError::failed(format!(
                    "the chat reply could not be read: {error}"
                )));
            }
        };
        if read == 0 {
            break;
        }
        raw.extend_from_slice(&buffer[..read]);
        if raw.len() > MAX_BODY_BYTES {
            return Err(ChatError::failed(
                "the chat reply exceeded 64 KiB".to_string(),
            ));
        }
    }

    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| ChatError::failed("the chat reply has no header terminator".to_string()))?;
    let (header, rest) = raw.split_at(split + 4);
    let header = String::from_utf8_lossy(header);
    let code: u16 = header
        .lines()
        .next()
        .unwrap_or_default()
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .ok_or_else(|| ChatError::failed("the chat reply has no status code".to_string()))?;

    let chunked = header.lines().any(|line| {
        line.to_ascii_lowercase().starts_with("transfer-encoding:")
            && line.to_ascii_lowercase().contains("chunked")
    });
    let body = if chunked {
        decode_chunked(rest)
            .map_err(|error| ChatError::failed(format!("the chat reply is malformed: {error}")))?
    } else {
        rest.to_vec()
    };

    if code != 200 {
        return Err(ChatError::from_sidecar(code, &body));
    }

    let result: WorkerChatResult = serde_json::from_slice(&body)
        .map_err(|_| ChatError::failed("the chat reply is invalid".to_string()))?;
    if result.limit == 0 || result.remaining > result.limit {
        return Err(ChatError::failed("the chat reply is invalid".to_string()));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    /// Reads until the request body declared by `Content-Length` has arrived.
    /// The client can send headers and body in separate TCP segments; reading
    /// only once leaves unread body bytes and makes Windows reset the socket
    /// before the response is consumed.
    fn read_request(stream: &mut TcpStream) -> String {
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
        String::from_utf8_lossy(&raw).into_owned()
    }

    fn stub(status_line: &'static str) -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("stub address").port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let request = read_request(&mut stream);
            let response =
                format!("{status_line}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}");
            stream
                .write_all(response.as_bytes())
                .expect("write response");
            request
        });
        (port, handle)
    }

    #[test]
    fn post_revoke_sends_post_and_bearer_token() {
        let (port, handle) = stub("HTTP/1.1 200 OK");

        post_revoke(port, "tok", Duration::from_secs(2)).expect("revoke");

        let request = handle.join().expect("stub thread");
        assert!(
            request.starts_with("POST /revoke HTTP/1.1\r\n"),
            "{request}"
        );
        assert!(
            request.contains("Authorization: Bearer tok\r\n"),
            "{request}"
        );
    }

    #[test]
    fn post_revoke_explains_a_missing_session() {
        let (port, handle) = stub("HTTP/1.1 503 Service Unavailable");

        let error = post_revoke(port, "tok", Duration::from_secs(2)).expect_err("must fail");

        let _ = handle.join().expect("stub thread");
        assert!(error.contains("no active server session"), "{error}");
    }

    #[test]
    fn post_revoke_explains_a_failed_server_revoke() {
        let (port, handle) = stub("HTTP/1.1 502 Bad Gateway");

        let error = post_revoke(port, "tok", Duration::from_secs(2)).expect_err("must fail");

        let _ = handle.join().expect("stub thread");
        assert!(error.contains("did not confirm the revocation"), "{error}");
        assert!(error.contains("credentials were kept"), "{error}");
    }

    /// Records the full request including the JSON body and answers with a
    /// `Content-Length` response, like the sidecar's non-chunked paths.
    fn json_stub(
        status_line: &'static str,
        body: &'static str,
    ) -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("stub address").port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let request = read_request(&mut stream);
            let response = format!(
                "{status_line}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream
                .write_all(response.as_bytes())
                .expect("write response");
            request
        });
        (port, handle)
    }

    /// Answers with HTTP/1.1 chunked encoding, which is what Node's
    /// `res.end(json)` produces when no `Content-Length` is set.
    fn chunked_stub(
        status_line: &'static str,
        chunks: &'static [&'static str],
    ) -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("stub address").port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let request = read_request(&mut stream);
            let mut response =
                format!("{status_line}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
            for chunk in chunks {
                response.push_str(&format!("{:x}\r\n{chunk}\r\n", chunk.len()));
            }
            response.push_str("0\r\n\r\n");
            stream
                .write_all(response.as_bytes())
                .expect("write response");
            request
        });
        (port, handle)
    }

    #[test]
    fn post_chat_sends_the_transcript_and_parses_the_reply() {
        let (port, handle) = json_stub(
            "HTTP/1.1 200 OK",
            r#"{"output":"hello","remaining":9,"limit":10}"#,
        );
        let messages = vec![
            WorkerChatMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            },
            WorkerChatMessage {
                role: "assistant".to_string(),
                content: "hey".to_string(),
            },
        ];

        let result = post_chat(port, "tok", &messages, Duration::from_secs(2)).expect("chat");

        let request = handle.join().expect("stub thread");
        assert!(request.starts_with("POST /chat HTTP/1.1\r\n"), "{request}");
        assert!(
            request.contains("Authorization: Bearer tok\r\n"),
            "{request}"
        );
        assert!(
            request.contains("Content-Type: application/json"),
            "{request}"
        );
        assert!(
            request.contains(r#""messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"hey"}]"#),
            "{request}"
        );
        assert_eq!(result.output, "hello");
        assert_eq!(result.remaining, 9);
        assert_eq!(result.limit, 10);
    }

    #[test]
    fn post_chat_decodes_a_chunked_sidecar_reply() {
        let (port, handle) = chunked_stub(
            "HTTP/1.1 200 OK",
            &[r#"{"output":"hel"#, r#"lo","remaining":1,"limit":10}"#],
        );
        let messages = vec![WorkerChatMessage {
            role: "user".to_string(),
            content: "hi".to_string(),
        }];

        let result = post_chat(port, "tok", &messages, Duration::from_secs(2)).expect("chat");

        let _ = handle.join().expect("stub thread");
        assert_eq!(result.output, "hello");
        assert_eq!(result.remaining, 1);
    }

    #[test]
    fn post_chat_maps_the_daily_limit_and_keeps_the_message() {
        let (port, handle) = json_stub(
            "HTTP/1.1 429 Too Many Requests",
            r#"{"error":{"code":"WORKER_CHAT_LIMIT_REACHED","message":"Daily free chat limit reached. It resets at 00:00 UTC."}}"#,
        );
        let messages = vec![WorkerChatMessage {
            role: "user".to_string(),
            content: "hi".to_string(),
        }];

        let error =
            post_chat(port, "tok", &messages, Duration::from_secs(2)).expect_err("must fail");

        let _ = handle.join().expect("stub thread");
        assert_eq!(error.code(), "WORKER_CHAT_LIMIT_REACHED");
        assert!(error.to_string().contains("00:00 UTC"), "{error}");
    }

    #[test]
    fn post_chat_explains_a_missing_session() {
        let (port, handle) = json_stub(
            "HTTP/1.1 503 Service Unavailable",
            r#"{"error":{"code":"NO_SESSION","message":"Start the worker first."}}"#,
        );
        let messages = vec![WorkerChatMessage {
            role: "user".to_string(),
            content: "hi".to_string(),
        }];

        let error =
            post_chat(port, "tok", &messages, Duration::from_secs(2)).expect_err("must fail");

        let _ = handle.join().expect("stub thread");
        assert_eq!(error.code(), "NO_SESSION");
        assert!(
            error.to_string().contains("Start the worker first"),
            "{error}"
        );
    }

    #[test]
    fn post_chat_explains_no_capacity() {
        let (port, handle) = json_stub(
            "HTTP/1.1 503 Service Unavailable",
            r#"{"error":{"code":"NO_CAPACITY","message":"No contributor is online right now. Your free message was not used."}}"#,
        );
        let messages = vec![WorkerChatMessage {
            role: "user".to_string(),
            content: "hi".to_string(),
        }];

        let error =
            post_chat(port, "tok", &messages, Duration::from_secs(2)).expect_err("must fail");

        let _ = handle.join().expect("stub thread");
        assert_eq!(error.code(), "NO_CAPACITY");
        assert!(
            error.to_string().contains("No contributor is online"),
            "{error}"
        );
    }

    #[test]
    fn post_chat_rejects_an_invalid_request_locally() {
        let messages = vec![WorkerChatMessage {
            role: "system".to_string(),
            content: "x".to_string(),
        }];

        let error = post_chat(9, "tok", &messages, Duration::from_secs(1))
            .expect_err("invalid role must fail before any connect");
        assert_eq!(error.code(), "WORKER_CHAT_INVALID");
    }

    #[test]
    fn post_chat_without_a_port_is_a_missing_session() {
        let messages = vec![WorkerChatMessage {
            role: "user".to_string(),
            content: "hi".to_string(),
        }];

        let error = post_chat(0, "", &messages, Duration::from_secs(1)).expect_err("must fail");
        assert_eq!(error.code(), "NO_SESSION");
    }
}

/// Decodes an HTTP/1.1 chunked body. Node answers `res.end(json)` with chunked
/// encoding when no `Content-Length` is set, which is exactly Task 3's server.
fn decode_chunked(mut raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut decoded = Vec::new();
    loop {
        let line_end = raw
            .windows(2)
            .position(|window| window == b"\r\n")
            .ok_or_else(|| "chunked body has no size line".to_string())?;
        let size_line = std::str::from_utf8(&raw[..line_end])
            .map_err(|_| "chunk size line is not ASCII".to_string())?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| format!("invalid chunk size {size_hex:?}"))?;
        raw = &raw[line_end + 2..];
        if size == 0 {
            return Ok(decoded);
        }
        if raw.len() < size {
            return Err("chunked body is truncated".to_string());
        }
        decoded.extend_from_slice(&raw[..size]);
        raw = &raw[size..];
        if raw.starts_with(b"\r\n") {
            raw = &raw[2..];
        }
    }
}
