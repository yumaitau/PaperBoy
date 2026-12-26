use super::*;
use std::io::Read;
use std::net::TcpListener;
use std::thread;
use std::time::Duration;

#[test]
fn open_tracking_boolean_is_sent_in_patch_body() {
    for enabled in [true, false] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        // Parse before starting the server so invalid arguments fail promptly.
        let cli = Cli::try_parse_from([
            "paperboy",
            "--api-key",
            "test-key",
            "--base-url",
            &endpoint,
            "open-tracking",
            "update",
            &enabled.to_string(),
        ])
        .unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut headers = Vec::new();
            let mut byte = [0];
            while !headers.ends_with(b"\r\n\r\n") {
                stream.read_exact(&mut byte).unwrap();
                headers.push(byte[0]);
            }
            let headers = String::from_utf8(headers).unwrap();
            assert!(headers.starts_with("PATCH /api/v1/open-tracking HTTP/1.1\r\n"));
            let length: usize = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse().unwrap())
                })
                .unwrap();
            let mut body = vec![0; length];
            stream.read_exact(&mut body).unwrap();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .unwrap();
            serde_json::from_slice::<Value>(&body).unwrap()
        });
        let client = PaperBoyClient::new(&cli.base_url, &cli.api_key).unwrap();
        dispatch(&client, cli.command).unwrap();
        assert_eq!(server.join().unwrap(), json!({"enabled": enabled}));
    }
}

#[test]
fn open_tracking_requires_a_boolean_value() {
    for value in [None, Some("yes")] {
        let mut args = vec![
            "paperboy",
            "--api-key",
            "test-key",
            "--base-url",
            "http://localhost:3000",
            "open-tracking",
            "update",
        ];
        if let Some(value) = value {
            args.push(value);
        }
        assert!(Cli::try_parse_from(args).is_err());
    }
}

#[test]
fn path_segments_percent_encode_reserved_characters() {
    assert_eq!(encode_path_segment("abc-123"), "abc-123");
    assert_eq!(encode_path_segment("."), "%2E");
    assert_eq!(encode_path_segment(".."), "%2E%2E");
    assert_eq!(
        encode_path_segment("../other?x=1#y"),
        "..%2Fother%3Fx%3D1%23y"
    );
}

#[test]
fn api_command_normalizes_lowercase_http_method() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let cli = Cli::try_parse_from([
        "paperboy",
        "--api-key",
        "test-key",
        "--base-url",
        &endpoint,
        "api",
        "get",
        "/api/v1/templates",
    ])
    .unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut headers = Vec::new();
        let mut byte = [0];
        while !headers.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            headers.push(byte[0]);
        }
        let headers = String::from_utf8(headers).unwrap();
        assert!(
            headers.starts_with("GET /api/v1/templates HTTP/1.1\r\n"),
            "unexpected request line: {headers}"
        );
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
            .unwrap();
    });
    let client = PaperBoyClient::new(&cli.base_url, &cli.api_key).unwrap();
    dispatch(&client, cli.command).unwrap();
    server.join().unwrap();
}

#[test]
fn email_send_rejects_conflicting_template_and_inline_flags() {
    let client = PaperBoyClient::new("http://127.0.0.1:1", "test-key").unwrap();
    let conflicting = Cli::try_parse_from([
        "paperboy",
        "--api-key",
        "test-key",
        "--base-url",
        "http://127.0.0.1:1",
        "email",
        "send",
        "--from",
        "news@example.com",
        "--to",
        "reader@example.net",
        "--template-id",
        "11111111-1111-4111-8111-111111111111",
        "--subject",
        "Should fail",
    ])
    .unwrap();
    assert!(dispatch(&client, conflicting.command).is_err());

    let orphan_data = Cli::try_parse_from([
        "paperboy",
        "--api-key",
        "test-key",
        "--base-url",
        "http://127.0.0.1:1",
        "email",
        "send",
        "--from",
        "news@example.com",
        "--to",
        "reader@example.net",
        "--subject",
        "Inline",
        "--text",
        "Hello",
        "--data",
        "{\"a\":1}",
    ])
    .unwrap();
    assert!(dispatch(&client, orphan_data.command).is_err());
}

#[test]
fn empty_or_control_path_ids_and_invalid_timeouts_are_rejected() {
    assert!(require_path_segment("", "template ID").is_err());
    assert!(require_path_segment("abc\r\ndef", "template ID").is_err());
    assert_eq!(require_path_segment("abc-123", "template ID").unwrap(), "abc-123");

    for invalid_timeout in ["0", "86401", "-5"] {
        assert!(Cli::try_parse_from([
            "paperboy",
            "--api-key",
            "test-key",
            "--base-url",
            "http://localhost:3000",
            "--timeout",
            invalid_timeout,
            "template",
            "list",
        ])
        .is_err());
    }

    assert!(read_bounded_text_file(Path::new(".")).is_err());
}

#[test]
fn client_refuses_cross_host_redirects() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut headers = Vec::new();
        let mut byte = [0];
        while !headers.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            headers.push(byte[0]);
        }
        stream
            .write_all(
                b"HTTP/1.1 302 Found\r\nLocation: https://evil.example/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
    });
    let client = PaperBoyClient::new(&endpoint, "test-key").unwrap();
    let err = client.get("/api/v1/templates").unwrap_err();
    assert!(
        format!("{err:#}").contains("cross-host redirect"),
        "unexpected error: {err:#}"
    );
    server.join().unwrap();
}

#[test]
fn client_refuses_cross_port_redirects_on_same_host() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let other_port_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let other_addr = other_port_listener.local_addr().unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut headers = Vec::new();
        let mut byte = [0];
        while !headers.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            headers.push(byte[0]);
        }
        let response = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://{other_addr}/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(response.as_bytes()).unwrap();
    });
    let client = PaperBoyClient::new(&endpoint, "test-key").unwrap();
    let err = client.get("/api/v1/templates").unwrap_err();
    assert!(
        format!("{err:#}").contains("cross-host redirect"),
        "unexpected error: {err:#}"
    );
    server.join().unwrap();
}

#[test]
fn client_refuses_redirects_with_embedded_credentials() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let endpoint = format!("http://{addr}");
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut headers = Vec::new();
        let mut byte = [0];
        while !headers.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            headers.push(byte[0]);
        }
        let response = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://user:secret@{addr}/api/v1/templates\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(response.as_bytes()).unwrap();
    });
    let client = PaperBoyClient::new(&endpoint, "test-key").unwrap();
    let err = client.get("/api/v1/templates").unwrap_err();
    assert!(
        format!("{err:#}").contains("embedded credentials"),
        "unexpected error: {err:#}"
    );
    server.join().unwrap();
}

#[test]
fn require_path_segment_rejects_dot_segments() {
    for bad in ["", ".", "..", "abc\n123"] {
        assert!(require_path_segment(bad, "id").is_err(), "expected {bad:?} to fail");
    }
    assert_eq!(require_path_segment("abc-123", "id").unwrap(), "abc-123");

    let cli = Cli::try_parse_from([
        "paperboy",
        "--api-key",
        "test-key",
        "--base-url",
        "http://127.0.0.1:1",
        "email",
        "get",
        "..",
    ])
    .unwrap();
    let client = PaperBoyClient::new(&cli.base_url, &cli.api_key).unwrap();
    let err = dispatch(&client, cli.command).unwrap_err();
    assert!(
        format!("{err:#}").contains("dot segments"),
        "expected dot segment rejection before network call, got: {err:#}"
    );

    let bad_method_cli = Cli::try_parse_from([
        "paperboy",
        "--api-key",
        "test-key",
        "--base-url",
        "http://127.0.0.1:1",
        "api",
        "GET\r\n",
        "/api/v1/templates",
    ])
    .unwrap();
    let bad_method_err = dispatch(&client, bad_method_cli.command).unwrap_err();
    assert!(
        format!("{bad_method_err:#}").contains("control characters"),
        "expected control character method rejection, got: {bad_method_err:#}"
    );

    let bad_ct_cli = Cli::try_parse_from([
        "paperboy",
        "--api-key",
        "test-key",
        "--base-url",
        "http://127.0.0.1:1",
        "api",
        "POST",
        "/api/v1/templates",
        "--body",
        "{}",
        "--content-type",
        "application/json\t",
    ])
    .unwrap();
    let bad_ct_err = dispatch(&client, bad_ct_cli.command).unwrap_err();
    assert!(
        format!("{bad_ct_err:#}").contains("Content-Type"),
        "expected invalid Content-Type rejection, got: {bad_ct_err:#}"
    );
}

#[test]
fn every_command_says_what_it_does() {
    fn undescribed(command: &clap::Command, path: &str, found: &mut Vec<String>) {
        for sub in command.get_subcommands() {
            let name = format!("{path} {}", sub.get_name());
            if sub.get_about().is_none() {
                found.push(name.clone());
            }
            undescribed(sub, &name, found);
        }
    }
    let mut found = Vec::new();
    undescribed(&<Cli as clap::CommandFactory>::command(), "paperboy", &mut found);
    assert!(found.is_empty(), "no description: {found:?}");
}
