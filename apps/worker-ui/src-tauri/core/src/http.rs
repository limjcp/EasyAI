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
        line.to_ascii_lowercase()
            .starts_with("transfer-encoding:")
            && line.to_ascii_lowercase().contains("chunked")
    });
    let body = if chunked {
        decode_chunked(body)?
    } else {
        body.to_vec()
    };

    serde_json::from_slice(&body).map_err(|error| format!("status JSON is invalid: {error}"))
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
