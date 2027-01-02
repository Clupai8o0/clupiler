//! ComfyUI over the SSH forward. No redirects, proxy, credentials or URLs from the pod.
use super::{Answer, Jobs, State};
use crate::runpod::rules::Metrics;
use serde_json::{json, Value};
use std::io::Read;
use std::time::{Duration, Instant};

// Every waiting job comes with its whole graph, also those made on the ComfyUI page.
const JSON_LIMIT: u64 = 32 * 1024 * 1024;
const IMAGE_LIMIT: u64 = 64 * 1024 * 1024;
const CHECK: Duration = Duration::from_secs(4);

// A dropped tunnel must not lose an accepted job or cause a second POST.
#[derive(Debug)]
pub(super) enum PollError {
    Retry(String),
    Failed(String),
}

impl From<String> for PollError {
    fn from(why: String) -> Self {
        Self::Failed(why)
    }
}

impl From<&str> for PollError {
    fn from(why: &str) -> Self {
        Self::Failed(why.into())
    }
}

impl From<ureq::Error> for PollError {
    fn from(error: ureq::Error) -> Self {
        match error {
            ureq::Error::Transport(_) => Self::Retry("ComfyUI did not answer. Check again.".into()),
            ureq::Error::Status(code, _) => Self::Failed(format!("ComfyUI returned HTTP {code}.")),
        }
    }
}

pub(super) struct Client<'a> {
    jobs: &'a Jobs,
    run: &'a str,
    until: Instant,
    http: ureq::Agent,
}

impl Jobs {
    pub fn healthy(&self, run: &str) -> bool {
        Client::new(self, run, Instant::now() + CHECK)
            .get("/system_stats")
            .is_ok()
    }

    pub fn metrics(&self, run: &str) -> Option<Metrics> {
        let client = Client::new(self, run, Instant::now() + CHECK);
        let queue = client.get("/queue").ok()?;
        let running = queue["queue_running"].as_array()?.len();
        let waiting = queue["queue_pending"].as_array()?.len();
        let history = client.get("/history?max_items=1").ok();
        let history = history.as_ref().and_then(Value::as_object);
        if history.is_none() && running + waiting == 0 {
            return None;
        }
        Some(Metrics {
            running: running as f64,
            waiting: waiting as f64,
            newest: history.and_then(|map| map.keys().next().cloned()),
            known: true,
            ..Metrics::default()
        })
    }
}

impl<'a> Client<'a> {
    pub fn new(jobs: &'a Jobs, run: &'a str, until: Instant) -> Self {
        let http = ureq::AgentBuilder::new()
            .try_proxy_from_env(false)
            .redirects(0)
            .build();
        Self {
            jobs,
            run,
            until,
            http,
        }
    }

    fn request(
        &self,
        method: &str,
        path: &str,
        timeout: Duration,
    ) -> Result<ureq::Request, String> {
        let port = self.jobs.port(self.run)?;
        let left = self.until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("ComfyUI is still busy.".into());
        }
        Ok(self
            .http
            .request(method, &format!("http://127.0.0.1:{port}{path}"))
            .timeout(timeout.min(left)))
    }

    fn get(&self, path: &str) -> Result<Value, PollError> {
        let response = self
            .request("GET", path, CHECK)
            .map_err(PollError::Retry)?
            .call()?;
        if response.status() != 200 {
            return Err("Unexpected reply from ComfyUI.".into());
        }
        let bytes = read(response, JSON_LIMIT)?;
        serde_json::from_slice(&bytes).map_err(|_| "ComfyUI returned unreadable data.".into())
    }

    pub fn prompt(&self, graph: Value) -> Result<String, String> {
        let request = self.request("POST", "/prompt", Duration::from_secs(10))?;
        let id = uuid::Uuid::new_v4().to_string();
        let response = match request
            .set("Content-Type", "application/json")
            .send_string(&json!({"prompt": graph, "prompt_id": id}).to_string())
        {
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            // It may have been taken: the queue knows, and asking again would pay twice.
            Err(_) => return Ok(id),
        };
        let success = (200..300).contains(&response.status());
        let bytes = match read(response, JSON_LIMIT) {
            Ok(bytes) => bytes,
            Err(PollError::Retry(_)) if success => return Ok(id),
            Err(PollError::Failed(why) | PollError::Retry(why)) => return Err(why),
        };
        let value: Value =
            serde_json::from_slice(&bytes).map_err(|_| "ComfyUI did not return a prompt id.")?;
        if !success
            || !value["error"].is_null()
            || (value["prompt_id"].is_null() && value["node_errors"].is_object())
        {
            return Err(reason(&value));
        }
        value["prompt_id"]
            .as_str()
            .filter(|id| {
                (1..=128).contains(&id.len())
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            })
            .map(str::to_owned)
            .ok_or_else(|| "ComfyUI did not return a valid prompt id.".into())
    }

    pub fn poll(&self, id: &str, answer: &mut Answer) -> Result<Option<Vec<Value>>, PollError> {
        let mut history = self.get(&format!("/history/{id}"))?;
        if let Some(record) = history.get_mut(id) {
            answer.ahead = 0;
            if record["status"]["status_str"] == "error" || record["status"]["completed"] == false {
                return Err(reason(record).into());
            }
            let outputs = record
                .get_mut("outputs")
                .and_then(Value::as_object_mut)
                .ok_or("ComfyUI returned no pictures.")?;
            // The app's graph has one SaveImage. Its node id need not be fixed across models.
            let images = outputs
                .values_mut()
                .find_map(|node| node.get_mut("images")?.as_array_mut())
                .ok_or("ComfyUI returned no pictures.")?;
            return Ok(Some(std::mem::take(images)));
        }
        let queue = self.get("/queue")?;
        let ours = |row: &Value| row[1].as_str() == Some(id);
        if let (Some(running), Some(pending)) = (
            queue["queue_running"].as_array(),
            queue["queue_pending"].as_array(),
        ) {
            if running.iter().any(ours) {
                answer.state = State::Running;
                answer.ahead = 0;
                answer.missing = 0;
            } else if let Some(at) = pending.iter().position(ours) {
                answer.state = State::Queued;
                answer.ahead = running.len() + at;
                answer.missing = 0;
            } else {
                // Once can mean it finished between the two reads.
                answer.missing += 1;
                if answer.missing == 3 {
                    return Err("ComfyUI no longer has this picture. Ask for it again.".into());
                }
            }
        }
        Ok(None)
    }

    pub fn view(&self, image: &Value) -> Result<Vec<u8>, PollError> {
        let filename = image["filename"]
            .as_str()
            .ok_or("The picture has no filename.")?;
        let folder = image["subfolder"].as_str().unwrap_or("");
        if matches!(filename, "" | "." | "..")
            || filename.contains(['/', '\\', ':', '\0'])
            || folder.contains(['\\', ':', '\0'])
            || (!folder.is_empty()
                && folder
                    .split('/')
                    .any(|part| matches!(part, "" | "." | "..")))
            || image["type"].as_str().is_some_and(|kind| kind != "output")
        {
            return Err("Unexpected ComfyUI output path.".into());
        }
        let response = self
            .request("GET", "/view", Duration::from_secs(20))
            .map_err(PollError::Retry)?
            .query("filename", filename)
            .query("subfolder", folder)
            .query("type", "output")
            .call()?;
        if response.status() != 200 {
            return Err("ComfyUI could not send the picture.".into());
        }
        read(response, IMAGE_LIMIT)
    }
}

fn read(response: ureq::Response, limit: u64) -> Result<Vec<u8>, PollError> {
    let too_big = "ComfyUI's answer was too large.";
    if response
        .header("Content-Length")
        .and_then(|s| s.parse::<u64>().ok())
        .is_some_and(|n| n > limit)
    {
        return Err(too_big.into());
    }
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| PollError::Retry("Could not read ComfyUI's answer.".into()))?;
    if bytes.len() as u64 > limit {
        return Err(too_big.into());
    }
    Ok(bytes)
}

fn reason(value: &Value) -> String {
    let node = value["node_errors"]
        .as_object()
        .into_iter()
        .flat_map(|map| map.values())
        .find_map(|node| node["errors"].as_array()?.first());
    let execution = value["status"]["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|message| message[1]["exception_message"].as_str());
    let error = node.unwrap_or(&value["error"]);
    let message = execution
        .or_else(|| error["message"].as_str())
        .or_else(|| error.as_str())
        .unwrap_or("ComfyUI could not make the picture.");
    match error["details"].as_str().filter(|d| !d.is_empty()) {
        Some(detail) => format!("{message}: {detail}"),
        None => message.into(),
    }
    .chars()
    .take(300)
    .collect()
}
