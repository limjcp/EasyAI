//! Minimal loopback HTTP client for `GET /status` (native worker app, Task 4).
//!
//! The only endpoint the core talks to is the sidecar's plain-HTTP listener on
//! `127.0.0.1` (Task 3). A tiny std-only client keeps the core dependency-free
//! and testable headless; no TLS, redirects, or proxies are involved because
//! the target is always loopback.

use crate::status::SidecarStatus;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

/// Response body cap: a status payload is a few hundred bytes.
const MAX_BODY_BYTES: usize = 64 * 1024;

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    fn stub(status_line: &'static str) -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("stub address").port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut raw = vec![0u8; 4096];
            let read = stream.read(&mut raw).expect("read request");
            let response =
                format!("{status_line}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}");
            stream
                .write_all(response.as_bytes())
                .expect("write response");
            String::from_utf8_lossy(&raw[..read]).into_owned()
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
