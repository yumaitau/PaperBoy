use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::Command;
use std::thread;
use std::time::Duration;

fn request(response: &'static [u8]) -> std::process::Output {
    request_with(response, &["api", "GET", "/test"]).0
}

/// What the command printed, and the head of the request it made.
fn request_with(response: &'static [u8], command: &[&str]) -> (std::process::Output, String) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = Vec::new();
        let mut byte = [0];
        while !request.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            request.push(byte[0]);
        }
        stream.write_all(response).unwrap();
        String::from_utf8(request).unwrap()
    });
    let output = Command::new(env!("CARGO_BIN_EXE_paperboy"))
        .args([
            "--api-key",
            "test-key",
            "--base-url",
            &format!("http://{address}"),
        ])
        .args(command)
        .output()
        .unwrap();
    (output, server.join().unwrap())
}

#[test]
fn incomplete_success_body_exits_with_error() {
    let output =
        request(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{\"id\":");
    assert!(!output.status.success(), "unexpected success: {output:?}");
    assert!(
        output.stdout.is_empty(),
        "printed a synthetic success response"
    );
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("Could not read PaperBoy response body")
    );
}

#[test]
fn genuinely_empty_success_body_remains_successful() {
    let output = request(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
    assert!(output.status.success(), "{output:?}");
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value, serde_json::json!({"ok": true, "status": 204}));
}

#[test]
fn oversized_response_body_is_rejected_without_printing_stdout() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut req = Vec::new();
        let mut byte = [0];
        while !req.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            req.push(byte[0]);
        }
        let body_len = 20 * 1024 * 1024 + 64;
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {body_len}\r\nConnection: close\r\n\r\n"
        );
        let _ = stream.write_all(header.as_bytes());
        let chunk = vec![b'a'; 64 * 1024];
        let mut remaining = body_len;
        while remaining > 0 {
            let n = remaining.min(chunk.len());
            if stream.write_all(&chunk[..n]).is_err() {
                break;
            }
            remaining -= n;
        }
    });
    let output = Command::new(env!("CARGO_BIN_EXE_paperboy"))
        .args([
            "--api-key",
            "test-key",
            "--base-url",
            &format!("http://{address}"),
            "api",
            "GET",
            "/test",
        ])
        .output()
        .unwrap();
    server.join().unwrap();
    assert!(!output.status.success(), "unexpected success: {output:?}");
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("exceeded"));
}

#[test]
fn oversized_declared_content_length_fails_fast_without_reading_body() {
    let output = request(
        b"HTTP/1.1 200 OK\r\nContent-Length: 99999999999\r\nConnection: close\r\n\r\n",
    );
    assert!(!output.status.success(), "unexpected success: {output:?}");
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("exceeded"));
}

#[test]
fn help_does_not_show_the_api_key() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_paperboy"))
        .arg("--help")
        .env("PAPERBOY_API_KEY", "not-a-real-key")
        .output()
        .unwrap();
    let help = String::from_utf8(output.stdout).unwrap();
    assert!(help.contains("PAPERBOY_API_KEY"), "{help}");
    assert!(!help.contains("not-a-real-key"), "{help}");
}

#[test]
fn a_retry_key_reaches_the_server() {
    let batch = std::env::temp_dir().join(format!("paperboy-batch-{}.json", std::process::id()));
    std::fs::write(&batch, "[]").unwrap();
    let file = batch.to_str().unwrap();
    let create = [
        "broadcast", "create", "--audience-id", "a", "--from", "news@example.com", "--name", "News",
        "--template-id", "t", "--idempotency-key", "news-42",
    ];
    for command in [&create[..], &["email", "batch", file, "--idempotency-key", "news-42"]] {
        let (output, head) = request_with(
            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
            command,
        );
        assert!(output.status.success(), "{output:?}");
        assert!(head.to_lowercase().contains("idempotency-key: news-42\r\n"), "{head}");
    }
    std::fs::remove_file(&batch).unwrap();
}
