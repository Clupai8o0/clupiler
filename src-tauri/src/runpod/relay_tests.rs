use super::Relay;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(3);

fn pair() -> (Relay, SocketAddr, TcpListener) {
    pair_with_tunnel(true)
}

fn pair_with_tunnel(alive: bool) -> (Relay, SocketAddr, TcpListener) {
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let relay = Relay::start(listener, upstream.local_addr().unwrap().port(), move || {
        alive
    })
    .unwrap();
    (relay, addr, upstream)
}

fn send(addr: SocketAddr, request: &str) -> TcpStream {
    let mut client = TcpStream::connect(addr).unwrap();
    client.set_read_timeout(Some(WAIT)).unwrap();
    client.write_all(request.as_bytes()).unwrap();
    client
}

fn accept(upstream: &TcpListener) -> TcpStream {
    let start = Instant::now();
    let stream = loop {
        if let Ok((stream, _)) = upstream.accept() {
            break stream;
        }
        assert!(start.elapsed() < WAIT, "no upstream request");
        std::thread::sleep(Duration::from_millis(5));
    };
    stream.set_nonblocking(false).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    stream
}

fn received(upstream: &TcpListener) -> (TcpStream, String, Vec<u8>) {
    let mut reader = BufReader::new(accept(upstream));
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        assert_ne!(reader.read_line(&mut head).unwrap(), 0);
    }
    let length = head.lines().find_map(|line| {
        line.to_lowercase()
            .strip_prefix("content-length:")?
            .trim()
            .parse()
            .ok()
    });
    let mut body = vec![0; length.unwrap_or(0)];
    reader.read_exact(&mut body).unwrap();
    (reader.into_inner(), head, body)
}

#[test]
fn folds_system_and_developer_text_and_keeps_the_picture_and_headers() {
    let (_relay, addr, upstream) = pair();
    let user =
        json!({"role":"user","content":[{"type":"image_url","image_url":{"url":"data:..."}}]});
    let body = json!({"stream":true, "messages":[
        user, {"role":"developer","content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]},
        {"role":"assistant","content":"reply"}, {"role":"system","content":""},
        {"role":"system","content":"c"}
    ]});
    let mut client = send(
        addr,
        concat!(
            "POST /v1/chat/completions?stream=true HTTP/1.1\r\nHost: local\r\n",
            "Authorization: Bearer test\r\nConnection: keep-alive, X-Hop\r\nx-hop: drop\r\n",
            "Expect: 100-continue\r\nTransfer-Encoding: chunked\r\nTrailer: X-End\r\n\r\n"
        ),
    );
    let mut interim = [0; 25];
    client.read_exact(&mut interim).unwrap();
    assert_eq!(&interim, b"HTTP/1.1 100 Continue\r\n\r\n");
    for chunk in body.to_string().as_bytes().chunks(17) {
        write!(client, "{:x};x=y\r\n", chunk.len()).unwrap();
        client.write_all(chunk).unwrap();
        client.write_all(b"\r\n").unwrap();
    }
    client.write_all(b"0\r\nX-End: done\r\n\r\n").unwrap();
    let (_server, head, bytes) = received(&upstream);
    assert!(head.starts_with("POST /v1/chat/completions?stream=true HTTP/1.1\r\n"));
    assert!(head.contains("Authorization: Bearer test\r\n"));
    assert!(head.contains("Connection: close\r\n"));
    for dropped in [
        "x-hop",
        "keep-alive",
        "transfer-encoding",
        "trailer",
        "expect",
    ] {
        assert!(!head.to_lowercase().contains(dropped));
    }
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        json!({
            "stream":true, "messages":[{"role":"system","content":"a\n\nb\n\nc"},
                user, {"role":"assistant","content":"reply"}]
        })
    );
}

#[test]
fn preserves_unrelated_or_unrecognized_bodies_byte_for_byte() {
    let (_relay, addr, upstream) = pair();
    let developer = r#"{"messages": [ {"role":"developer","content":"x"} ]}"#;
    let chat = "POST /chat/completions";
    for (request, body) in [
        ("PATCH /chat/completions", developer),
        ("POST /v1/models?next=/chat/completions", developer),
        (chat, "not json"),
        (chat, r#"{"messages": [ {"role":"system","content":"x"} ]}"#),
        (chat, r#"{"messages": [ {"role":"user","content":"x"} ]}"#),
        (
            chat,
            r#"{"messages": [ {}, {"role":"system","content":"x"} ]}"#,
        ),
        (
            chat,
            r#"{"messages": [ {"role":"developer","content":null} ]}"#,
        ),
    ] {
        let _client = send(
            addr,
            &format!(
                "{request} HTTP/1.1\r\nHost: local\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
        );
        let (_server, head, bytes) = received(&upstream);
        assert!(head.starts_with(request));
        assert_eq!(bytes, body.as_bytes());
    }
}

#[test]
fn capacity_is_per_link_and_a_late_system_message_moves_first() {
    let (_busy, full, busy_upstream) = pair();
    let mut pending: Vec<_> = (0..super::CONNECTIONS)
        .map(|_| send(full, "GET / HTTP/1.1\r\n"))
        .collect();
    let _excess = send(full, "GET /excess HTTP/1.1\r\nHost: local\r\n\r\n");
    std::thread::sleep(Duration::from_millis(100));
    assert!(busy_upstream.accept().is_err());

    let (_relay, addr, upstream) = pair();
    let body =
        r#"{"messages":[{"role":"user","content":"hi"}, {"role":"system","content":"act"}]}"#;
    let mut client = send(
        addr,
        &format!(
            "POST /v1/chat/completions HTTP/1.1\r\nHost: local\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        ),
    );
    let (mut server, _, bytes) = received(&upstream);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["messages"][0]["role"],
        "system"
    );
    let reply = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n0\r\n\r\n";
    server.write_all(reply).unwrap();
    drop(server);
    let mut actual = Vec::new();
    client.read_to_end(&mut actual).unwrap();
    assert_eq!(actual, reply);

    // The one that had to wait gets its turn.
    drop(pending.pop());
    assert!(received(&busy_upstream).1.starts_with("GET /excess "));
}

#[test]
fn a_rewritten_request_keeps_the_order_of_everything_else() {
    let user = r#"{"role":"user", "content":"z \u00e9"}"#;
    let tools = r#"[{"type":"function","function":{"name":"edit","parameters":{"oldString":1.0,"newString":2}}}]"#;
    let body = format!(
        r#"{{"tools":{tools},"messages":[{{"role":"system","content":"a"}},{user},{{"role":"system","content":"b"}}]}}"#
    );
    let sent = String::from_utf8(super::rewrite(body.as_bytes()).unwrap()).unwrap();
    assert!(sent.contains(tools), "{sent}");
    assert!(sent.contains(user), "{sent}");
    assert_eq!(
        serde_json::from_str::<Value>(&sent).unwrap()["messages"][0],
        json!({"role":"system","content":"a\n\nb"})
    );
}

#[test]
fn a_refused_upload_still_gets_its_answer() {
    let (_relay, addr, _upstream) = pair();
    let mut client = send(
        addr,
        "POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 134217729\r\n\r\n",
    );
    client.write_all(&vec![b'x'; 4 * 1024 * 1024]).unwrap();
    client.shutdown(std::net::Shutdown::Write).unwrap();
    let mut answer = String::new();
    client.read_to_string(&mut answer).unwrap();
    assert!(answer.starts_with("HTTP/1.1 413 "), "{answer}");
}

#[test]
fn rejects_bad_framing_and_large_requests_before_connecting() {
    let (_relay, addr, upstream) = pair();
    for (status, rest) in [
        (
            400,
            "Content-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n",
        ),
        (400, "Content-Length: 0\r\nContent-Length: 5\r\n\r\n"),
        (400, "Content-Length : 0\r\n\r\n"),
        (400, "Transfer-Encoding: chunked\r\n\r\nx\r\n"),
        (400, "Transfer-Encoding: chunked\r\n\r\n1\r\na!!"),
        (
            413,
            "Content-Length: 134217729\r\nExpect: 100-continue\r\n\r\n",
        ),
        (413, "Transfer-Encoding: chunked\r\n\r\n8000001\r\n"),
        (413, &format!("X-Large: {}\r\n\r\n", "x".repeat(65536))),
    ] {
        let client = send(addr, &format!("POST / HTTP/1.1\r\nHost: local\r\n{rest}"));
        let line = BufReader::new(client).lines().next().unwrap().unwrap();
        assert!(line.starts_with(&format!("HTTP/1.1 {status} ")), "{line}");
    }
    assert!(upstream.accept().is_err());
}

#[test]
fn a_reused_inner_port_gets_no_request() {
    let (_relay, addr, upstream) = pair_with_tunnel(false);
    let mut client = send(
        addr,
        "GET / HTTP/1.1\r\nHost: local\r\nAuthorization: test\r\n\r\n",
    );
    let mut server = accept(&upstream);
    assert_eq!(server.read(&mut [0]).unwrap(), 0);
    let line = BufReader::new(&mut client).lines().next().unwrap().unwrap();
    assert!(line.starts_with("HTTP/1.1 502 "));
}

#[test]
fn early_rejection_reaches_the_client_even_if_the_server_stops_reading() {
    let (_relay, addr, upstream) = pair();
    let mut client = send(
        addr,
        "POST /upload HTTP/1.1\r\nHost: local\r\nContent-Length: 16777216\r\n\r\n",
    );
    client.write_all(&vec![b'x'; 16 * 1024 * 1024]).unwrap();
    let mut server = accept(&upstream);
    let reply = b"HTTP/1.1 413 Too Large\r\nContent-Length: 0\r\n\r\n";
    server.write_all(reply).unwrap();
    let mut bytes = vec![0; reply.len()];
    client.read_exact(&mut bytes).unwrap();
    assert_eq!(bytes, reply);
}

#[test]
fn streams_immediately_and_cancels_a_silent_upstream_on_disconnect() {
    let (_relay, addr, upstream) = pair();
    let mut client = send(addr, "GET /stream HTTP/1.1\r\nHost: local\r\n\r\n");
    let (mut server, _, _) = received(&upstream);
    let first = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: first\n\n";
    server.write_all(first).unwrap();
    let mut bytes = vec![0; first.len()];
    client.read_exact(&mut bytes).unwrap();
    assert_eq!(bytes, first);
    drop(client);
    assert_eq!(server.read(&mut [0]).unwrap(), 0);
}

#[test]
fn dropping_a_relay_closes_both_ends_and_releases_its_port() {
    let (relay, addr, upstream) = pair();
    let mut pending = send(addr, "POST / HTTP/1.1\r\n");
    let mut client = send(addr, "GET / HTTP/1.1\r\nHost: local\r\n\r\n");
    let (mut server, _, _) = received(&upstream);
    drop(relay);
    let _again = TcpListener::bind(addr).unwrap();
    for stream in [&mut pending, &mut client, &mut server] {
        assert_eq!(stream.read(&mut [0]).unwrap(), 0);
    }
}

#[test]
fn missing_tunnel_returns_an_openai_error() {
    let (_relay, addr, upstream) = pair();
    drop(upstream);
    let mut client = send(addr, "GET / HTTP/1.1\r\nHost: local\r\n\r\n");
    let mut reply = String::new();
    client.read_to_string(&mut reply).unwrap();
    assert!(reply.starts_with("HTTP/1.1 502 "));
    let body = reply.split_once("\r\n\r\n").unwrap().1;
    assert!(serde_json::from_str::<Value>(body).unwrap()["error"]["message"].is_string());
}
