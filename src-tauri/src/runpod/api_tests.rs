use super::*;
use serde_json::json;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

#[test]
fn api_base_follows_smoke_rules() {
    let base = || Some("http://127.0.0.1:9999/v2".into());
    assert_eq!(api_base(false, true, base), RUNPOD_DEFAULT_BASE);
    assert_eq!(api_base(true, false, base), RUNPOD_DEFAULT_BASE);
    assert_eq!(api_base(true, true, || None), NO_RUNPOD_API);
    assert_eq!(
        api_base(true, true, || Some("http://127.0.0.1:4321".into())),
        "http://127.0.0.1:4321"
    );
    assert_eq!(
        api_base(true, true, || Some("http://localhost:4321".into())),
        NO_RUNPOD_API
    );
}

#[test]
fn new_pod_body_validation() {
    let mut pod = sample_pod();
    pod.stop_at = None;
    pod.queue_until = None;
    assert!(new_pod_body(&pod).is_err());
    pod.stop_at = Some(1_700_000_000);
    pod.queue_until = Some(1_700_001_000);
    assert!(new_pod_body(&pod).is_err());
    pod.queue_until = None;
    pod.run_once = true;
    pod.queue_until = Some(1_700_001_000);
    assert!(new_pod_body(&pod).is_err());
}

#[test]
fn new_pod_body_run_once_and_secure() {
    let pod = sample_pod();
    let body = new_pod_body(&pod).unwrap();
    assert_eq!(body["cloud"], "SECURE");
    assert_eq!(body["startSsh"], false);
    assert_eq!(body["startJupyter"], false);
    assert_eq!(body["restarts"]["policy"], "NEVER");
    assert_eq!(body["restarts"]["terminateOnExit"], true);
}

#[test]
fn id_validation_rejects_bad_chars() {
    let client = Runpod::new(RUNPOD_DEFAULT_BASE, HUB_DEFAULT_BASE, "k");
    let err = client.pod("bad/id").unwrap_err();
    match err {
        ApiError::Rejected { status: 0, .. } => {}
        other => panic!("expected rejected, got {other}"),
    }
}

fn sample_pod() -> NewPod {
    NewPod {
        name: "test-pod".into(),
        image: "img:latest".into(),
        args: vec!["--serve".into()],
        env: vec![("A".into(), "b".into())],
        disk_gb: 50,
        ports: vec!["22/tcp".into()],
        volume: None,
        data_center: "US-TX-3".into(),
        compute: Compute::Gpu {
            id: "NVIDIA GeForce RTX 4090".into(),
            count: 1,
            min_cuda: None,
        },
        stop_at: Some(1_700_000_000),
        run_once: true,
        queue_until: None,
    }
}

#[derive(Clone, Default)]
struct Hit {
    method: String,
    path: String,
    body: String,
    idempotency: Option<String>,
}

struct Fake {
    port: u16,
    log: Arc<Mutex<Vec<Hit>>>,
    stop: Arc<std::sync::atomic::AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl Fake {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let log = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let thread_log = log.clone();
        let thread_stop = stop.clone();
        let handle = std::thread::spawn(move || serve(listener, thread_log, thread_stop));
        Self {
            port,
            log,
            stop,
            handle: Some(handle),
        }
    }

    fn base(&self) -> String {
        format!("http://127.0.0.1:{}/v2", self.port)
    }

    fn entries(&self) -> Vec<Hit> {
        self.log.lock().unwrap().clone()
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn serve(
    listener: TcpListener,
    log: Arc<Mutex<Vec<Hit>>>,
    stop: Arc<std::sync::atomic::AtomicBool>,
) {
    while !stop.load(std::sync::atomic::Ordering::Relaxed) {
        match listener.accept() {
            Ok((mut stream, _)) => {
                stream.set_nonblocking(false).unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).is_err() {
                    continue;
                }
                let mut line = String::new();
                let mut content_length = 0usize;
                let mut idempotency = None;
                let mut retry_after = None;
                loop {
                    line.clear();
                    if reader.read_line(&mut line).is_err() || line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.strip_prefix("Content-Length: ") {
                        content_length = v.trim().parse().unwrap_or(0);
                    }
                    if let Some(v) = line.strip_prefix("Idempotency-Key: ") {
                        idempotency = Some(v.trim().to_string());
                    }
                }
                let mut body = vec![0u8; content_length];
                if content_length > 0 {
                    let _ = std::io::Read::read_exact(&mut reader, &mut body);
                }
                let parts: Vec<_> = request_line.split_whitespace().collect();
                let (method, path) = if parts.len() >= 2 {
                    (parts[0].to_string(), parts[1].to_string())
                } else {
                    (String::new(), String::new())
                };
                let body_text = String::from_utf8_lossy(&body).into_owned();
                log.lock().unwrap().push(Hit {
                    method: method.clone(),
                    path: path.clone(),
                    body: body_text.clone(),
                    idempotency,
                });
                let (status, response_body, headers) =
                    route(&method, &path, &body_text, &mut retry_after);
                let mut header = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                    response_body.len()
                );
                if let Some(seconds) = retry_after {
                    header.push_str(&format!("Retry-After: {seconds}\r\n"));
                }
                for (name, value) in headers {
                    header.push_str(&format!("{name}: {value}\r\n"));
                }
                header.push_str("\r\n");
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(response_body.as_bytes());
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(3));
            }
            Err(_) => break,
        }
    }
}

fn route(
    method: &str,
    path: &str,
    body: &str,
    retry_after: &mut Option<u64>,
) -> (&'static str, String, Vec<(&'static str, String)>) {
    if path.starts_with("/api/models/owner/") {
        let mut model = json!({
            "sha": "abcd", "siblings": [{"rfilename":"a.safetensors","size":7}]
        });
        if path.contains("/pipeline?") {
            model["pipeline_tag"] = json!("image-text-to-text");
        } else if path.contains("/tagged?") {
            model["tags"] = json!(["other", "any-to-any"]);
        }
        return ("200 OK", model.to_string(), vec![]);
    }
    if path == "/owner/vision/resolve/abcd/config.json" {
        return ("200 OK", r#"{"vision_config":{}}"#.into(), vec![]);
    }
    if path == "/owner/text/resolve/abcd/config.json" {
        return ("200 OK", r#"{"vision_config":null}"#.into(), vec![]);
    }
    if method == "GET" && path == "/v2/billing/balance" {
        return (
            "200 OK",
            r#"{"balanceAmount":12.5,"billingMode":"prepaid"}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/account" {
        return (
            "200 OK",
            r#"{"id":"user_1","email":"someone@example.com"}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path.starts_with("/v2/catalog/datacenters") {
        return (
            "200 OK",
            r#"{"dataCenters":[{"id":"NO-PRICE","name":"A","networkVolumes":{"supported":true,"types":["STANDARD"]}},{"id":"DISK-ONLY","podDiskPrice":{"containerDiskPerGbMonth":0.2}}]}"#.into(),
            vec![],
        );
    }
    if method == "POST" && path == "/v2/network-volumes" {
        return (
            "201 Created",
            r#"{"id":"vol9","name":"n","size":250,"dataCenter":"US-TX-3","type":"STANDARD"}"#
                .into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/error/account-limit" {
        return (
            "409 Conflict",
            r#"{"detail":"too many GPUs","code":"GPU_CONCURRENCY_EXCEEDED"}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path.starts_with("/v2/pods") && path.contains("cursor=page2") {
        return (
            "200 OK",
            r#"{"pods":[{"id":"p2","name":"n2","status":"RUNNING","cost":1.0,"ssh":{"proxy":null,"direct":null},"restarts":{"policy":"ALWAYS","max":null,"terminateOnExit":false,"count":0,"lastExitCode":null},"runtime":null}],"pagination":{"hasNextPage":false,"nextCursor":null}}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/pods" {
        return (
            "200 OK",
            r#"{"pods":[{"id":"p1","name":"n1","status":"RUNNING","cost":2.0,"ssh":{"proxy":null,"direct":{"host":"h","port":22,"username":"u","command":"ssh"}},"restarts":{"policy":"ALWAYS","max":null,"terminateOnExit":false,"count":1,"lastExitCode":7},"runtime":{"gpus":[{"util":50,"memoryUtil":60}]}}],"pagination":{"hasNextPage":true,"nextCursor":"page2"}}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/pods/p1" {
        return (
            "200 OK",
            r#"{"id":"p1","name":"n1","status":"RUNNING","cost":2.0,"ssh":{"proxy":null,"direct":null},"restarts":{"policy":"ALWAYS","max":null,"terminateOnExit":false,"count":0,"lastExitCode":null},"runtime":null}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/pods/missing" {
        return (
            "404 Not Found",
            r#"{"title":"Not Found","status":404,"detail":"pod not found"}"#.into(),
            vec![],
        );
    }
    if method == "POST" && path == "/v2/pods" {
        if body.contains("no-capacity") {
            return (
                "400 Bad Request",
                r#"{"title":"Bad Request","status":400,"detail":"no longer any instances for this GPU"}"#.into(),
                vec![],
            );
        }
        if body.contains("queue") {
            return (
                "202 Accepted",
                r#"{"id":"q1","status":"WAITING","podId":null,"failureReason":null,"name":"q","image":"i","templateId":null,"gpu":{"id":"g","count":1},"cloud":"SECURE","dataCenterIds":[],"queue":{},"createdAt":"2026-01-01T00:00:00Z","resolvedAt":null}"#.into(),
                vec![],
            );
        }
        return (
            "201 Created",
            r#"{"id":"new1","name":"created","status":"RUNNING","cost":3.0,"ssh":{"proxy":null,"direct":null},"restarts":{"policy":"NEVER","max":null,"terminateOnExit":true,"count":0,"lastExitCode":null},"runtime":null}"#.into(),
            vec![],
        );
    }
    if method == "DELETE" && path == "/v2/pods/gone" {
        return (
            "404 Not Found",
            r#"{"title":"Not Found","status":404,"detail":"gone"}"#.into(),
            vec![],
        );
    }
    if method == "DELETE" && path.starts_with("/v2/pods/") {
        return ("204 No Content", String::new(), vec![]);
    }
    if method == "GET" && path == "/v2/billing/pods?podId=p1&startTime=2026-01-01T00%3A00%3A00Z&endTime=2026-01-02T00%3A00%3A00Z" {
        return (
            "200 OK",
            r#"{"records":[{"podId":"p1","totalAmount":1.5,"gpuAmount":1.0,"cpuAmount":0.0,"diskAmount":0.5,"timeBilledMs":1,"diskSpaceBilledGb":1},{"podId":"p1","totalAmount":2.0,"gpuAmount":2.0,"cpuAmount":0.0,"diskAmount":0.0,"timeBilledMs":1,"diskSpaceBilledGb":1}],"metadata":{}}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path.contains("/v2/billing/pods") && path.contains("podId=empty") {
        return ("200 OK", r#"{"records":[],"metadata":{}}"#.into(), vec![]);
    }
    if method == "POST" && path == "/v2/pods/p1/exec" {
        return (
            "200 OK",
            r#"{"stdout":"out","stderr":"err","exitCode":0,"timedOut":false,"truncated":false,"durationMs":5}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/queued-pods/q1" {
        return (
            "200 OK",
            r#"{"id":"q1","status":"WAITING","podId":null,"failureReason":null,"name":"q","image":"i","templateId":null,"gpu":{"id":"g","count":1},"cloud":"SECURE","dataCenterIds":[],"queue":{},"createdAt":"2026-01-01T00:00:00Z","resolvedAt":null}"#.into(),
            vec![],
        );
    }
    if method == "GET"
        && path == "/v2/catalog/gpus?include=AVAILABILITY&product=POD&count=2&cloud=SECURE"
    {
        return (
            "200 OK",
            r#"{"gpus":[{"id":"g1","name":"G1","pool":null,"manufacturer":"NVIDIA","memory":24,"secure":true,"community":false,"price":{"secure":0.5,"community":0.1},"maxCount":{"secure":8,"community":0},"availability":"HIGH","dataCenters":[{"id":"US-TX-3","name":"TX","availability":"HIGH"}]},{"id":"g2","name":"G2","pool":null,"manufacturer":"NVIDIA","memory":8,"secure":false,"community":true,"price":{"community":0.2},"maxCount":{"secure":0,"community":1}}]}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path.starts_with("/v2/network-volumes") && path.contains("cursor=v2") {
        return (
            "200 OK",
            r#"{"networkVolumes":[],"pagination":{"hasNextPage":false,"nextCursor":null}}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/network-volumes" {
        return (
            "200 OK",
            r#"{"networkVolumes":[{"id":"vol1","name":"data","size":100,"dataCenter":"US-TX-3","type":"STANDARD"}],"pagination":{"hasNextPage":true,"nextCursor":"v2"}}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/error/offline" {
        return (
            "503 Service Unavailable",
            r#"{"detail":"down"}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/error/unclear" {
        return (
            "500 Internal Server Error",
            r#"{"detail":"broken"}"#.into(),
            vec![],
        );
    }
    if method == "POST" && path == "/v2/error/unclear" {
        return (
            "500 Internal Server Error",
            r#"{"detail":"broken"}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/error/unauthorized" {
        return (
            "403 Forbidden",
            r#"{"detail":"secret-key lacks access"}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/error/busy" {
        *retry_after = Some(99);
        return (
            "429 Too Many Requests",
            r#"{"detail":"slow down"}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/error/conflict" {
        return (
            "409 Conflict",
            r#"{"detail":"already exists"}"#.into(),
            vec![],
        );
    }
    if method == "GET" && path == "/v2/error/rejected" {
        return ("418 I'm a teapot", r#"{"detail":"nope"}"#.into(), vec![]);
    }
    if method == "GET" && path == "/v2/error/bad-json" {
        return ("200 OK", "not json".into(), vec![]);
    }
    if method == "GET" && path == "/v2/pods?page=broken" {
        return (
            "200 OK",
            r#"{"pods":[],"pagination":{"hasNextPage":true,"nextCursor":null}}"#.into(),
            vec![],
        );
    }
    (
        "404 Not Found",
        r#"{"title":"Not Found","status":404,"detail":"unhandled fake route"}"#.into(),
        vec![],
    )
}

#[test]
fn balance_reads_are_shared_for_twenty_seconds_but_start_always_checks() {
    use crate::runpod::{read_balance, Seen};

    let fake = Fake::start();
    let client = Runpod::new(&fake.base(), &fake.base(), "k");
    let seen = Mutex::new(Seen::default());
    let read = |at, fresh| read_balance(&seen, &client, at, fresh).unwrap();
    assert_eq!(read(100, false), 12.5);
    assert_eq!(read(119, false), 12.5);
    assert_eq!(fake.entries().len(), 1);
    assert_eq!(read(120, false), 12.5);
    assert_eq!(fake.entries().len(), 2);
    assert_eq!(read(121, true), 12.5);
    assert_eq!(read(140, false), 12.5);
    assert_eq!(fake.entries().len(), 3);
    assert_eq!(seen.lock().unwrap().balance, Some((12.5, 121)));
}

#[test]
fn fake_runpod_client() {
    let fake = Fake::start();
    let hub = fake.base().replace("/v2", "");
    let client = Runpod::new(&fake.base(), &hub, "secret-key");
    assert!((client.balance().unwrap() - 12.5).abs() < f64::EPSILON);
    let pods = client.pods().unwrap();
    assert_eq!(pods.len(), 2);
    assert_eq!(pods[0].ssh, Some(("h".into(), 22, "u".into())));
    assert_eq!(pods[0].gpu_use, vec![50]);
    let created = client.create_pod(&sample_pod()).unwrap();
    assert!(matches!(created, Created::Pod(_)));
    let entries = fake.entries();
    assert!(entries
        .iter()
        .any(|e| e.idempotency.as_deref() == Some("test-pod")));
    let mut queued = sample_pod();
    queued.stop_at = None;
    queued.queue_until = Some(1_800_000_000);
    queued.run_once = false;
    let q = client.create_pod(&queued).unwrap();
    assert!(matches!(q, Created::Queued(ref id) if id == "q1"));
    assert!(!fake.entries().iter().any(|e| e.method == "POST"
        && e.path == "/v2/pods"
        && e.idempotency.is_some()
        && e.body.contains("queue")));
    client.delete_pod("gone").unwrap();
    let err = client.pod("missing").unwrap_err();
    assert!(matches!(err, ApiError::NotFound));
    let bill = client
        .pod_bill(
            "p1",
            OffsetDateTime::parse("2026-01-01T00:00:00Z", &Rfc3339)
                .unwrap()
                .unix_timestamp(),
            OffsetDateTime::parse("2026-01-02T00:00:00Z", &Rfc3339)
                .unwrap()
                .unix_timestamp(),
        )
        .unwrap();
    assert_eq!(bill, Some(3.5));
    let gpus = client.gpus(2).unwrap();
    assert_eq!(gpus.len(), 1);
    assert_eq!(gpus[0].id, "g1");
    let vols = client.volumes().unwrap();
    assert_eq!(vols.len(), 1);
    assert_eq!(vols[0].id, "vol1");
}

#[test]
fn pod_list_pagination_must_finish() {
    let fake = Fake::start();
    let hub = fake.base().replace("/v2", "");
    let client = Runpod::new(&fake.base(), &hub, "k");
    let err = client
        .pages("/pods?page=broken", "pods", parse_pod)
        .unwrap_err();
    assert!(matches!(err, ApiError::Unclear(_)));
}

#[test]
fn error_rules_and_redaction() {
    let fake = Fake::start();
    let hub = fake.base().replace("/v2", "");
    let client = Runpod::new(&fake.base(), &hub, "secret-key");
    let err = client
        .runpod_json("GET", "/error/offline", None, None)
        .unwrap_err();
    assert!(matches!(err, ApiError::Offline(_)));
    let err = client
        .runpod_json("GET", "/error/unclear", None, None)
        .unwrap_err();
    assert!(matches!(err, ApiError::Offline(_)));
    let err = client
        .runpod_json("POST", "/error/unclear", Some(&json!({})), None)
        .unwrap_err();
    assert!(matches!(err, ApiError::Unclear(_)));
    let err = client
        .runpod_json("GET", "/error/unauthorized", None, None)
        .unwrap_err();
    match &err {
        ApiError::Unauthorized(d) => {
            assert!(d.contains("[key]"));
            assert!(!d.contains("secret-key"));
        }
        other => panic!("{other}"),
    }
    let err = client
        .runpod_json("GET", "/error/busy", None, None)
        .unwrap_err();
    assert!(matches!(err, ApiError::Busy { retry_after: 99 }));
    let err = client
        .runpod_json("GET", "/error/conflict", None, None)
        .unwrap_err();
    assert!(matches!(err, ApiError::Conflict(_)));
    let err = client
        .runpod_json("GET", "/error/rejected", None, None)
        .unwrap_err();
    match err {
        ApiError::Rejected { status: 418, .. } => {}
        other => panic!("{other}"),
    }
    let err = client
        .runpod_json("GET", "/error/bad-json", None, None)
        .unwrap_err();
    assert!(matches!(err, ApiError::Offline(_)));
    let mut bad = sample_pod();
    bad.image = "no-capacity".into();
    let err = client.create_pod(&bad).unwrap_err();
    assert!(matches!(err, ApiError::NoCapacity(_)));
}

fn hub_fake() -> (
    String,
    Arc<std::sync::atomic::AtomicBool>,
    std::thread::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_t = stop.clone();
    let handle = std::thread::spawn(move || {
        while !stop_t.load(std::sync::atomic::Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut request_line = String::new();
                    if reader.read_line(&mut request_line).is_err() {
                        continue;
                    }
                    let path = request_line
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("")
                        .to_string();
                    let mut line = String::new();
                    let mut content_length = 0usize;
                    loop {
                        line.clear();
                        if reader.read_line(&mut line).is_err() || line == "\r\n" {
                            break;
                        }
                        if let Some(v) = line.strip_prefix("Content-Length: ") {
                            content_length = v.trim().parse().unwrap_or(0);
                        }
                    }
                    let mut skip = vec![0u8; content_length];
                    if content_length > 0 {
                        let _ = std::io::Read::read_exact(&mut reader, &mut skip);
                    }
                    let (status, body) = if path
                        == "/api/models/owner/exact/revision/0123abcd?blobs=true"
                    {
                        (
                            "200 OK",
                            r#"{"sha":"0123abcd","siblings":[{"rfilename":"a.safetensors","size":7}]}"#
                                .to_string(),
                        )
                    } else if path.contains("/gated?") {
                        ("403 Forbidden", r#"{"error":"gated"}"#.to_string())
                    } else if path.contains("/private?") {
                        (
                            "401 Unauthorized",
                            r#"{"error":"private repo"}"#.to_string(),
                        )
                    } else if path.contains("/missing?") {
                        ("404 Not Found", r#"{"error":"not found"}"#.to_string())
                    } else if path.contains("/asks?") {
                        (
                            "200 OK",
                            r#"{"sha":"abc","gated":"auto","siblings":[{"rfilename":"a.safetensors","size":1}]}"#
                                .to_string(),
                        )
                    } else if path.contains("/gguf?") {
                        (
                            "200 OK",
                            r#"{"sha":"abc","gated":false,"siblings":[{"rfilename":"a.gguf","size":1}]}"#
                                .to_string(),
                        )
                    } else if path.contains("/adapter?") {
                        (
                            "200 OK",
                            r#"{"sha":"abc","siblings":[{"rfilename":"x/adapter_model.safetensors","size":1}]}"#
                                .to_string(),
                        )
                    } else if path.contains("/nosize?") {
                        (
                            "200 OK",
                            r#"{"sha":"abc","siblings":[{"rfilename":"a.safetensors"}]}"#
                                .to_string(),
                        )
                    } else {
                        (
                            "200 OK",
                            r#"{"sha":"abc","siblings":[{"rfilename":"a.safetensors","size":10},{"rfilename":"b.bin","size":5}],"cardData":{"license":"mit"}}"#.to_string(),
                        )
                    };
                    let header = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(body.as_bytes());
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(3));
                }
                Err(_) => break,
            }
        }
    });
    (format!("http://127.0.0.1:{port}"), stop, handle)
}

#[test]
fn hub_images_use_tags_before_trying_the_pinned_config() {
    let fake = Fake::start();
    let client = Runpod::new(NO_RUNPOD_API, &fake.base().replace("/v2", ""), "k");
    for (repo, expected, requests) in [
        ("pipeline", true, 1),
        ("tagged", true, 1),
        ("vision", true, 2),
        ("text", false, 2),
        ("missing-config", false, 2),
    ] {
        let before = fake.entries().len();
        let facts = client.model_facts(&format!("owner/{repo}"), "").unwrap();
        assert_eq!(facts.images, expected, "{repo}");
        assert_eq!(fake.entries().len() - before, requests, "{repo}");
    }
}

#[test]
fn hub_model_facts_cases() {
    let (hub, stop, handle) = hub_fake();
    let client = Runpod::new(NO_RUNPOD_API, &hub, "k");
    let facts = client.model_facts("owner/model", "").unwrap();
    // The .bin beside it is never downloaded.
    assert_eq!((facts.bytes, facts.files), (10, 1));
    let script = include_str!("pod/fetch.sh");
    let skip = script.lines().find(|l| l.starts_with("SKIP = ")).unwrap();
    assert_eq!(skip.matches("\"*.").count(), NOT_FETCHED.len());
    assert!(NOT_FETCHED
        .iter()
        .all(|end| skip.contains(&format!("\"*{end}\""))));
    assert!(client.model_facts("owner/gated", "").is_err());
    assert!(client.model_facts("owner/private", "").is_err());
    assert!(client.model_facts("owner/missing", "").is_err());
    assert!(client.model_facts("owner/nosize", "").is_err());
    let said = |repo: &str| client.model_facts(repo, "").unwrap_err().to_string();
    assert!(said("owner/asks").contains("not open to everyone"));
    assert!(said("owner/gguf").contains("no safetensors"));
    assert!(said("owner/adapter").contains("no safetensors"));
    assert!(client.model_facts("bad/../name", "").is_err());
    // The exact version the setup names, not the newest one.
    let exact = client.model_facts("owner/exact", "0123abcd").unwrap();
    assert_eq!((exact.revision.as_str(), exact.bytes), ("0123abcd", 7));
    assert!(client.model_facts("owner/exact", "../other").is_err());
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    let _ = handle.join();
}

#[test]
fn a_temporary_card_checks_the_disk_without_asking_for_cpus_or_storage() {
    use crate::runpod::{catalog, cost_card, first_setup, live_prices, Store};

    let fake = Fake::start();
    let client = Runpod::new(&fake.base(), &fake.base(), "k");
    let mut setup = first_setup();
    setup.gpus[0].id = "g1".into();
    setup.temporary = true;
    setup.volume_gb = 0;
    let facts = ModelFacts {
        repo: setup.model.clone(),
        revision: setup.revision.clone(),
        bytes: 40_000_000_000,
        files: 3,
        images: true,
        license: None,
    };
    let catalog = catalog(&client, &setup.gpus[0], setup.temporary).unwrap();
    let card = cost_card(&Store::default(), setup, 0, facts, &catalog).unwrap();
    assert!(card.images);
    let now = live_prices(&client, &card).unwrap();
    assert_eq!(now.gpu_hour, Some(1.0));
    assert_eq!(now.disk_hour, 82.0 * 0.2 / 730.0);
    assert_eq!(now.volume_gb_month, 0.0);
    assert_eq!(now.download, None);
    assert!(fake
        .entries()
        .iter()
        .all(|entry| entry.path.starts_with("/v2/catalog/gpus?")
            || entry.path.starts_with("/v2/catalog/datacenters?")));
}

#[test]
fn pod_bill_none_when_empty() {
    let fake = Fake::start();
    let hub = fake.base().replace("/v2", "");
    let client = Runpod::new(&fake.base(), &hub, "k");
    let none = client.pod_bill("empty", 0, 86_400).unwrap();
    assert_eq!(none, None);
}

#[test]
fn account_storage_kind_and_account_limits() {
    let fake = Fake::start();
    let hub = fake.base().replace("/v2", "");
    let client = Runpod::new(&fake.base(), &hub, "k");
    assert_eq!(client.account().unwrap(), "user_1");
    client.create_volume("n", 250, "US-TX-3").unwrap();
    let made = fake.entries();
    let made = made.iter().find(|e| e.method == "POST").unwrap();
    let body: serde_json::Value = serde_json::from_str(&made.body).unwrap();
    assert_eq!(body["type"], "STANDARD");
    let error = client
        .runpod_json("GET", "/error/account-limit", None, None)
        .unwrap_err();
    assert!(matches!(error, ApiError::Rejected { status: 409, .. }));
    // A place that names no price can't go on a cost card.
    assert!(client.places(false).unwrap().is_empty());
    let places = client.places(true).unwrap();
    assert_eq!(places.len(), 1);
    assert_eq!(places[0].disk_gb_month, 0.2);
}

#[test]
fn delete_click_checks_the_actual_key_account_and_expiry_before_sending_delete() {
    use crate::runpod::{
        answer, delete_asked_volume, store::OwnVolume, tests::test_service, types::AskKind,
        unix_now, QUOTE_LIFE,
    };

    for (account, expired) in [("old-account", false), ("user_1", true), ("user_1", false)] {
        let fake = Fake::start();
        let client = Runpod::new(&fake.base(), &fake.base(), "k");
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(dir.path());
        let now = unix_now();
        let id = service
            .shared
            .change(|store| {
                store.change_account(Some(account.into()));
                store.volumes.push(OwnVolume {
                    id: Some("vol1".into()),
                    name: "Clupiler storage".into(),
                    size_gb: 100,
                    data_center: "A".into(),
                    gb_month: 0.07,
                    models: vec![],
                    made_for: String::new(),
                    account: account.into(),
                    asked_at: now,
                });
                Ok(store
                    .agent_ask("chat", AskKind::Delete, None, Some("vol1"), now)?
                    .ask_id
                    .unwrap())
            })
            .unwrap();
        let before = service.shared.get();
        let result = answer(
            &service,
            &id,
            true,
            || now,
            |_| panic!("Delete checks its own key account"),
            |volume_id| {
                delete_asked_volume(&service, &client, &id, volume_id, || {
                    if expired {
                        now + QUOTE_LIFE
                    } else {
                        now
                    }
                })
            },
            |_| false,
        );
        let sent = fake
            .entries()
            .iter()
            .filter(|hit| hit.method == "DELETE")
            .count();
        if account != "user_1" || expired {
            assert!(result.is_err());
            assert_eq!(sent, 0);
            assert_eq!(service.shared.get(), before);
        } else {
            result.unwrap();
            assert_eq!(sent, 1);
            assert!(service.shared.get().volumes.is_empty());
            assert!(service.shared.get().asks.is_empty());
        }
    }
}
