//! One HTTP request per connection. Only the request may need changing.
use serde::Deserialize;
use serde_json::value::{to_raw_value, RawValue};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use tauri::http::{HeaderName, HeaderValue, Method, StatusCode, Uri};

/// More than this wait their turn, as they would in the model's own queue.
const CONNECTIONS: usize = 64;
const HEAD_LIMIT: usize = 64 * 1024;
const BODY_LIMIT: usize = 128 * 1024 * 1024;
const BAD: StatusCode = StatusCode::BAD_REQUEST;
const LARGE: StatusCode = StatusCode::PAYLOAD_TOO_LARGE;

pub(super) struct Relay {
    stop: Arc<AtomicBool>,
    listener: Option<JoinHandle<()>>,
}

impl Relay {
    pub fn start(
        listener: TcpListener,
        inner: u16,
        alive: impl Fn() -> bool + Send + Sync + 'static,
    ) -> io::Result<Self> {
        listener.set_nonblocking(true)?;
        let alive = Arc::new(alive);
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let handle = thread::Builder::new().spawn(move || {
            let mut workers: Vec<(Weak<TcpStream>, JoinHandle<()>)> = Vec::new();
            while !stopping.load(Ordering::Relaxed) {
                workers.retain(|(_, worker)| !worker.is_finished());
                let next = (workers.len() < CONNECTIONS).then(|| listener.accept());
                let Some(Ok((client, _))) = next else {
                    thread::park_timeout(Duration::from_millis(10));
                    continue;
                };
                let client = Arc::new(client);
                let socket = Arc::downgrade(&client);
                let alive = alive.clone();
                if let Ok(worker) =
                    thread::Builder::new().spawn(move || serve(&client, inner, &*alive))
                {
                    workers.push((socket, worker));
                }
            }
            drop(listener);
            for (socket, _) in &workers {
                if let Some(client) = socket.upgrade() {
                    let _ = client.shutdown(Shutdown::Both);
                }
            }
            for (_, worker) in workers {
                let _ = worker.join();
            }
        })?;
        Ok(Self {
            stop,
            listener: Some(handle),
        })
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(listener) = self.listener.take() {
            listener.thread().unpark();
            let _ = listener.join();
        }
    }
}

fn error(mut client: &TcpStream, status: StatusCode) {
    let message = status.canonical_reason().unwrap_or("Request failed");
    let body = json!({"error":{"message":message}}).to_string();
    let _ = write!(client, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    // Closing with unread bytes resets the connection, and the answer can be lost.
    let _ = client.shutdown(Shutdown::Write);
    let _ = client.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = io::copy(&mut Read::take(client, BODY_LIMIT as u64), &mut io::sink());
}

fn serve(mut client: &TcpStream, inner: u16, alive: &dyn Fn() -> bool) {
    let _ = client.set_nonblocking(false);
    let _ = client.set_read_timeout(Some(Duration::from_secs(60)));
    let (head, body) = match request(client) {
        Ok(request) => request,
        Err(status) => return error(client, status),
    };
    let _ = client.set_read_timeout(None);
    let addr = ([127, 0, 0, 1], inner).into();
    let Ok(upstream) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else {
        return error(client, StatusCode::BAD_GATEWAY);
    };
    // Check after connecting: a replacement listener must never receive the key.
    if !alive() {
        return error(client, StatusCode::BAD_GATEWAY);
    }
    thread::scope(|scope| {
        // A client can cancel while vLLM is silent, even before the first token.
        // Closing only its sending side looks the same from here, so that ends
        // the answer too, as it does behind nginx. OpenCode never does it.
        let mut peer = client;
        let tunnel = &upstream;
        scope.spawn(move || {
            let _ = io::copy(&mut peer, &mut io::sink());
            let _ = tunnel.shutdown(Shutdown::Both);
        });
        // The server can reject a large upload before reading it.
        let mut upload = &upstream;
        scope.spawn(move || {
            if upload
                .write_all(&head)
                .and_then(|_| upload.write_all(&body))
                .is_err()
            {
                let _ = upload.shutdown(Shutdown::Write);
            }
        });
        let mut server = &upstream;
        let mut first = [0; 8192];
        match server.read(&mut first) {
            Err(_) | Ok(0) => error(client, StatusCode::BAD_GATEWAY),
            Ok(n) => {
                if client.write_all(&first[..n]).is_ok() {
                    let _ = io::copy(&mut server, &mut client);
                }
            }
        }
        let _ = upstream.shutdown(Shutdown::Both);
        let _ = client.shutdown(Shutdown::Both);
    });
}

fn line(reader: &mut impl BufRead, left: &mut usize) -> Result<Vec<u8>, StatusCode> {
    let mut bytes = Vec::new();
    let n = reader
        .take(*left as u64 + 1)
        .read_until(b'\n', &mut bytes)
        .map_err(|_| BAD)?;
    *left = left.checked_sub(n).ok_or(LARGE)?;
    if !bytes.ends_with(b"\r\n") {
        return Err(BAD);
    }
    bytes.truncate(n - 2);
    Ok(bytes)
}

fn header(bytes: &[u8]) -> Result<(HeaderName, HeaderValue), StatusCode> {
    let colon = bytes.iter().position(|&b| b == b':').ok_or(BAD)?;
    let name = HeaderName::from_bytes(&bytes[..colon]).map_err(|_| BAD)?;
    let value = HeaderValue::from_bytes(&bytes[colon + 1..]).map_err(|_| BAD)?;
    Ok((name, value))
}

fn request(mut client: &TcpStream) -> Result<(Vec<u8>, Vec<u8>), StatusCode> {
    let mut reader = BufReader::new(client);
    let mut left = HEAD_LIMIT;
    let mut head = line(&mut reader, &mut left)?;
    let mut words = std::str::from_utf8(&head).map_err(|_| BAD)?.split(' ');
    let method = words
        .next()
        .ok_or(BAD)?
        .parse::<Method>()
        .map_err(|_| BAD)?;
    let uri = words.next().ok_or(BAD)?.parse::<Uri>().map_err(|_| BAD)?;
    if !matches!(words.next(), Some("HTTP/1.0" | "HTTP/1.1")) || words.next().is_some() {
        return Err(BAD);
    }
    let chat = method == Method::POST && uri.path().ends_with("/chat/completions");
    head.extend_from_slice(b"\r\n");
    let mut headers = Vec::new();
    let mut hop = HashSet::new();
    let mut length = None;
    let mut chunked = false;
    let mut expect = false;
    loop {
        let raw = line(&mut reader, &mut left)?;
        if raw.is_empty() {
            break;
        }
        let (name, value) = header(&raw)?;
        let text = || value.to_str().map(str::trim).map_err(|_| BAD);
        match name.as_str() {
            "content-length" => {
                let size = text()?;
                if length.is_some() || size.is_empty() || !size.bytes().all(|b| b.is_ascii_digit())
                {
                    return Err(BAD);
                }
                length = Some(size.parse().unwrap_or(usize::MAX));
            }
            "transfer-encoding" => {
                if chunked || !text()?.eq_ignore_ascii_case("chunked") {
                    return Err(BAD);
                }
                chunked = true;
            }
            "expect" if text()?.eq_ignore_ascii_case("100-continue") => expect = true,
            "connection" => {
                for field in text()?.split(',') {
                    hop.insert(field.trim().parse::<HeaderName>().map_err(|_| BAD)?);
                }
            }
            "keep-alive"
            | "proxy-connection"
            | "proxy-authorization"
            | "proxy-authenticate"
            | "te"
            | "trailer"
            | "upgrade" => {}
            _ => headers.push((name, raw)),
        }
    }
    if chunked && length.is_some() {
        return Err(BAD);
    }
    if length.unwrap_or(0) > BODY_LIMIT {
        return Err(LARGE);
    }
    if expect {
        client
            .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
            .map_err(|_| BAD)?;
    }
    let mut body = read_body(&mut reader, length, chunked)?;
    if chat {
        if let Some(rewritten) = rewrite(&body) {
            body = rewritten;
        }
    }
    for (name, raw) in headers {
        if !hop.contains(&name) {
            head.extend_from_slice(&raw);
            head.extend_from_slice(b"\r\n");
        }
    }
    if chunked || length.is_some() {
        write!(head, "Content-Length: {}\r\n", body.len()).unwrap();
    }
    head.extend_from_slice(b"Connection: close\r\n\r\n");
    Ok((head, body))
}

fn read_body(
    reader: &mut impl BufRead,
    length: Option<usize>,
    chunked: bool,
) -> Result<Vec<u8>, StatusCode> {
    let mut body = Vec::new();
    loop {
        let size = if chunked {
            let mut left = HEAD_LIMIT;
            let raw = line(reader, &mut left)?;
            let digits = raw.split(|&b| b == b';').next().ok_or(BAD)?;
            if digits.is_empty() || !digits.iter().all(u8::is_ascii_hexdigit) {
                return Err(BAD);
            }
            let size = usize::from_str_radix(std::str::from_utf8(digits).map_err(|_| BAD)?, 16)
                .map_err(|_| LARGE)?;
            if size == 0 {
                loop {
                    let trailer = line(reader, &mut left)?;
                    if trailer.is_empty() {
                        return Ok(body);
                    }
                    header(&trailer)?;
                }
            }
            size
        } else {
            length.unwrap_or(0)
        };
        if size > BODY_LIMIT - body.len() {
            return Err(LARGE);
        }
        let n = reader
            .take(size as u64)
            .read_to_end(&mut body)
            .map_err(|_| BAD)?;
        if n != size {
            return Err(BAD);
        }
        if !chunked {
            return Ok(body);
        }
        let mut end = [0; 2];
        reader.read_exact(&mut end).map_err(|_| BAD)?;
        if end != *b"\r\n" {
            return Err(BAD);
        }
    }
}

#[derive(Deserialize)]
struct Role<'a> {
    #[serde(borrow)]
    role: Cow<'a, str>,
}

/// Everything but the system messages keeps its own bytes: the order of a tool's
/// fields is part of what the model reads.
fn rewrite(body: &[u8]) -> Option<Vec<u8>> {
    let mut request: BTreeMap<String, &RawValue> = serde_json::from_slice(body).ok()?;
    let messages: Vec<&RawValue> = serde_json::from_str(request.get("messages")?.get()).ok()?;
    let mut texts = Vec::new();
    let mut others = Vec::new();
    let mut change = false;
    for (i, message) in messages.into_iter().enumerate() {
        let Role { role } = serde_json::from_str(message.get()).ok()?;
        if !matches!(&*role, "system" | "developer") {
            others.push(message);
            continue;
        }
        change |= i != 0 || role == "developer";
        let message: Value = serde_json::from_str(message.get()).ok()?;
        match &message["content"] {
            Value::String(text) => texts.push(text.clone()),
            Value::Array(parts) => {
                for part in parts {
                    if part["type"].as_str()? == "text" {
                        texts.push(part["text"].as_str()?.to_string());
                    }
                }
            }
            _ => return None,
        }
    }
    if !change {
        return None;
    }
    texts.retain(|text| !text.is_empty());
    let system = to_raw_value(&json!({"role":"system","content":texts.join("\n\n")})).ok()?;
    others.insert(0, &system);
    let messages = to_raw_value(&others).ok()?;
    request.insert("messages".into(), &messages);
    serde_json::to_vec(&request).ok()
}

#[cfg(test)]
#[path = "relay_tests.rs"]
mod tests;
