//! Runpod REST API v2 client and Hugging Face model lookups for the Runpod feature.

use crate::runpod::types::{
    CpuOffer, DataCenterStock, GpuOffer, ModelFacts, Place, PlaceStock, Stock,
};
use serde_json::{json, Map, Value};
use std::fmt;
use std::io::Read;
use std::time::Duration;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

const RUNPOD_DEFAULT_BASE: &str = "https://api.runpod.io/v2";
const HUB_DEFAULT_BASE: &str = "https://huggingface.co";
/// What a smoke run gets without a usable test server: no API at all.
const NO_RUNPOD_API: &str = "";
/// What `fetch.sh` leaves out, so it takes no time and no room.
const NOT_FETCHED: [&str; 8] = [
    ".py", ".pt", ".pth", ".bin", ".pkl", ".ckpt", ".gguf", ".onnx",
];
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, PartialEq)]
pub enum ApiError {
    Offline(String),
    Unauthorized(String),
    Rejected { status: u16, detail: String },
    NoCapacity(String),
    NotFound,
    Conflict(String),
    Busy { retry_after: u64 },
    Unclear(String),
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Offline(msg) => write!(f, "Runpod is unreachable: {msg}"),
            Self::Unauthorized(msg) => write!(f, "Runpod refused the API key: {msg}"),
            Self::Rejected { status, detail } => {
                write!(f, "Runpod rejected the request (HTTP {status}): {detail}")
            }
            Self::NoCapacity(msg) => write!(f, "Runpod has no GPU capacity: {msg}"),
            Self::NotFound => write!(f, "Runpod reported that resource was not found"),
            Self::Conflict(msg) => write!(f, "Runpod reported a conflict: {msg}"),
            Self::Busy { retry_after } => {
                write!(
                    f,
                    "Runpod is busy; try again in about {retry_after} seconds"
                )
            }
            Self::Unclear(msg) => write!(f, "Runpod gave an unclear answer: {msg}"),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct PodView {
    pub id: String,
    pub name: String,
    pub status: String,
    pub cost_hour: f64,
    pub started_at: Option<i64>,
    pub stop_at: Option<i64>,
    pub ssh: Option<(String, u16, String)>,
    pub gpu_use: Vec<u32>,
    pub gpu_memory: Vec<u32>,
    pub restarts: u32,
    pub last_exit: Option<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Compute {
    Gpu {
        id: String,
        count: u32,
        min_cuda: Option<String>,
    },
    Cpu {
        id: String,
        vcpus: u32,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct NewPod {
    pub name: String,
    pub image: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub disk_gb: u32,
    pub ports: Vec<String>,
    pub volume: Option<(String, String)>,
    pub data_center: String,
    pub compute: Compute,
    pub stop_at: Option<i64>,
    pub run_once: bool,
    pub queue_until: Option<i64>,
}

#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq)]
pub enum Created {
    Pod(PodView),
    Queued(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExecOut {
    pub stdout: String,
    pub stderr: String,
    pub code: Option<i64>,
    pub timed_out: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct QueuedView {
    pub id: String,
    pub name: String,
    pub status: String,
    pub pod_id: Option<String>,
    pub failure: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct VolumeView {
    pub id: String,
    pub name: String,
    pub size_gb: u32,
    pub data_center: String,
}

pub struct Runpod {
    base: String,
    hub: String,
    key: String,
    agent: ureq::Agent,
}

/// Only a debug smoke run may send requests to the local test server, and a
/// smoke run never reaches the real API: without a usable override it gets none.
pub fn api_base(debug: bool, smoke: bool, read: impl FnOnce() -> Option<String>) -> String {
    loopback_base(debug, smoke, read, RUNPOD_DEFAULT_BASE)
}

pub fn hub_base(debug: bool, smoke: bool, read: impl FnOnce() -> Option<String>) -> String {
    loopback_base(debug, smoke, read, HUB_DEFAULT_BASE)
}

fn loopback_base(
    debug: bool,
    smoke: bool,
    read: impl FnOnce() -> Option<String>,
    default: &str,
) -> String {
    if !(debug && smoke) {
        return default.into();
    }
    let Some(base) = read() else {
        return NO_RUNPOD_API.into();
    };
    let port = base
        .strip_prefix("http://127.0.0.1:")
        .and_then(|rest| rest.split('/').next())
        .unwrap_or_default();
    if port.bytes().all(|b| b.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|p| p != 0)
        && !base.contains(['?', '#', '\\'])
        && !base.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        base
    } else {
        NO_RUNPOD_API.into()
    }
}

impl Runpod {
    pub fn new(base: &str, hub: &str, key: &str) -> Self {
        let mut builder = ureq::AgentBuilder::new().timeout(HTTP_TIMEOUT);
        if base != RUNPOD_DEFAULT_BASE {
            builder = builder.redirects(0);
        }
        Self {
            base: base.trim_end_matches('/').to_string(),
            hub: hub.trim_end_matches('/').to_string(),
            key: key.to_string(),
            agent: builder.build(),
        }
    }

    pub fn for_key(key: &str) -> Self {
        let debug = cfg!(debug_assertions);
        let smoke = std::env::var_os("MONOCODE_SMOKE").is_some();
        let base = api_base(debug, smoke, || {
            std::env::var("MONOCODE_RUNPOD_API_BASE").ok()
        });
        let hub = hub_base(debug, smoke, || {
            std::env::var("MONOCODE_RUNPOD_HUB_BASE").ok()
        });
        Self::new(&base, &hub, key)
    }

    pub fn balance(&self) -> Result<f64, ApiError> {
        let value = self.runpod_json("GET", "/billing/balance", None, None)?;
        value
            .get("balanceAmount")
            .and_then(Value::as_f64)
            .ok_or_else(|| self.unclear_read("balance response was missing balanceAmount"))
    }

    /// Which account the key is for. The answer holds an email too; that is not read.
    pub fn account(&self) -> Result<String, ApiError> {
        let value = self.runpod_json("GET", "/account", None, None)?;
        value
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| self.unclear_read("account response was missing id"))
    }

    pub fn gpus(&self, count: u32) -> Result<Vec<GpuOffer>, ApiError> {
        let path =
            format!("/catalog/gpus?include=AVAILABILITY&product=POD&count={count}&cloud=SECURE");
        let value = self.runpod_json("GET", &path, None, None)?;
        let Some(list) = value.get("gpus").and_then(Value::as_array) else {
            return Err(self.unclear_read("GPU catalog response was missing gpus"));
        };
        let mut offers = Vec::new();
        for item in list {
            if !item.get("secure").and_then(Value::as_bool).unwrap_or(false) {
                continue;
            }
            let Some(price) = item.get("price") else {
                continue;
            };
            let Some(price_hour) = price.get("secure").and_then(Value::as_f64) else {
                continue;
            };
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| self.unclear_read("GPU catalog entry had no id"))?
                .to_string();
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&id)
                .to_string();
            let memory_gb = item.get("memory").and_then(Value::as_u64).unwrap_or(0) as u32;
            let max_count = item
                .get("maxCount")
                .and_then(|m| m.get("secure"))
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32;
            let stock = parse_stock(item.get("availability").and_then(Value::as_str));
            let mut data_centers = Vec::new();
            if let Some(dcs) = item.get("dataCenters").and_then(Value::as_array) {
                for dc in dcs {
                    if let (Some(id), Some(level)) = (
                        dc.get("id").and_then(Value::as_str),
                        dc.get("availability").and_then(Value::as_str),
                    ) {
                        data_centers.push(DataCenterStock {
                            id: id.to_string(),
                            stock: parse_stock(Some(level)),
                        });
                    }
                }
            }
            offers.push(GpuOffer {
                id,
                name,
                memory_gb,
                max_count,
                price_hour,
                stock,
                data_centers,
            });
        }
        Ok(offers)
    }

    pub fn places(&self, temporary: bool) -> Result<Vec<Place>, ApiError> {
        let value = self.runpod_json(
            "GET",
            "/catalog/datacenters?include=GPU_AVAILABILITY,CPU_AVAILABILITY",
            None,
            None,
        )?;
        let Some(list) = value.get("dataCenters").and_then(Value::as_array) else {
            return Err(self.unclear_read("datacenter catalog response was missing dataCenters"));
        };
        let mut places = Vec::new();
        for item in list {
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| self.unclear_read("datacenter entry had no id"))?
                .to_string();
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&id)
                .to_string();
            let volumes = item
                .get("networkVolumeTypes")
                .and_then(Value::as_array)
                .map(|types| {
                    types
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|t| t == "STANDARD")
                })
                .unwrap_or(false);
            let price = |group: &str, name: &str| item.get(group)?.get(name)?.as_f64();
            // A temporary pod can land here even if there is no price for storage.
            let Some(disk_gb_month) = price("podDiskPrice", "containerDiskPerGbMonth") else {
                continue;
            };
            let volume_gb_month = match price("networkVolumePrice", "standardPerGbMonth") {
                Some(price) => price,
                None if temporary => 0.0,
                None => continue,
            };
            let mut gpus = Vec::new();
            if let Some(list) = item.get("gpuAvailability").and_then(Value::as_array) {
                for entry in list {
                    push_place_stock(entry, &mut gpus);
                }
            }
            let mut cpus = Vec::new();
            if let Some(list) = item.get("cpuAvailability").and_then(Value::as_array) {
                for entry in list {
                    push_place_stock(entry, &mut cpus);
                }
            }
            places.push(Place {
                id,
                name,
                volumes,
                volume_gb_month,
                disk_gb_month,
                gpus,
                cpus,
            });
        }
        Ok(places)
    }

    pub fn cpus(&self) -> Result<Vec<CpuOffer>, ApiError> {
        let value = self.runpod_json("GET", "/catalog/cpus", None, None)?;
        let Some(list) = value.get("cpus").and_then(Value::as_array) else {
            return Err(self.unclear_read("CPU catalog response was missing cpus"));
        };
        let mut offers = Vec::new();
        for item in list {
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| self.unclear_read("CPU catalog entry had no id"))?
                .to_string();
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&id)
                .to_string();
            let price = item.get("price").and_then(|p| p.get("securePerVcpu"));
            let Some(price_vcpu_hour) = price.and_then(Value::as_f64) else {
                continue;
            };
            let max_disk_gb_per_vcpu = item
                .get("maxContainerDiskGbPerVcpu")
                .and_then(Value::as_u64)
                .unwrap_or(0) as f64;
            offers.push(CpuOffer {
                id,
                name,
                price_vcpu_hour,
                max_disk_gb_per_vcpu,
            });
        }
        Ok(offers)
    }

    pub fn pods(&self) -> Result<Vec<PodView>, ApiError> {
        self.pages("/pods", "pods", parse_pod)
    }

    pub fn pod(&self, id: &str) -> Result<PodView, ApiError> {
        let id = validate_id(id)?;
        let value = self.runpod_json("GET", &format!("/pods/{id}"), None, None)?;
        parse_pod(&value)
    }

    pub fn create_pod(&self, spec: &NewPod) -> Result<Created, ApiError> {
        let body = new_pod_body(spec).map_err(|msg| ApiError::Rejected {
            status: 0,
            detail: msg,
        })?;
        let queueing = spec.queue_until.is_some();
        let mut headers = Vec::new();
        if !queueing {
            headers.push(("Idempotency-Key", spec.name.as_str()));
        }
        let (status, value) = self.runpod_call("POST", "/pods", Some(&body), &headers)?;
        if status == 202 {
            let qid = value
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| self.unclear_write("queued pod response was missing id"))?
                .to_string();
            return Ok(Created::Queued(qid));
        }
        Ok(Created::Pod(parse_pod(&value)?))
    }

    pub fn set_stop_at(&self, id: &str, unix: i64) -> Result<(), ApiError> {
        let id = validate_id(id)?;
        let stop_at = unix_to_rfc3339(unix).map_err(|e| ApiError::Rejected {
            status: 0,
            detail: e,
        })?;
        let body = json!({ "stopAt": stop_at });
        let _ = self.runpod_json("PATCH", &format!("/pods/{id}"), Some(&body), None)?;
        Ok(())
    }

    pub fn delete_pod(&self, id: &str) -> Result<(), ApiError> {
        let id = validate_id(id)?;
        match self.runpod_empty("DELETE", &format!("/pods/{id}"), None) {
            Ok(()) | Err(ApiError::NotFound) => Ok(()),
            Err(other) => Err(other),
        }
    }

    pub fn exec(&self, id: &str, command: &[&str], timeout: u32) -> Result<ExecOut, ApiError> {
        let id = validate_id(id)?;
        let cmd: Vec<&str> = command.to_vec();
        if cmd.is_empty() {
            return Err(ApiError::Rejected {
                status: 0,
                detail: "exec needs at least one command argument".into(),
            });
        }
        let body = json!({
            "command": cmd,
            "timeoutSeconds": timeout,
        });
        let value = self.runpod_json("POST", &format!("/pods/{id}/exec"), Some(&body), None)?;
        Ok(ExecOut {
            stdout: value
                .get("stdout")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            stderr: value
                .get("stderr")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            code: value.get("exitCode").and_then(json_i64),
            timed_out: value
                .get("timedOut")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }

    /// Every place in the queue with this exact name, for when the answer to "queue it" never came.
    pub fn find_queued(&self, name: &str) -> Result<Vec<QueuedView>, ApiError> {
        let mut all = self.pages("/queued-pods", "queuedPods", parse_queued)?;
        all.retain(|queued| queued.name == name);
        Ok(all)
    }

    pub fn queued(&self, id: &str) -> Result<QueuedView, ApiError> {
        let id = validate_id(id)?;
        let value = self.runpod_json("GET", &format!("/queued-pods/{id}"), None, None)?;
        parse_queued(&value)
    }

    pub fn cancel_queued(&self, id: &str) -> Result<(), ApiError> {
        let id = validate_id(id)?;
        match self.runpod_empty("DELETE", &format!("/queued-pods/{id}"), None) {
            Ok(()) | Err(ApiError::NotFound) => Ok(()),
            Err(other) => Err(other),
        }
    }

    pub fn volumes(&self) -> Result<Vec<VolumeView>, ApiError> {
        self.pages("/network-volumes", "networkVolumes", parse_volume)
    }

    pub fn create_volume(
        &self,
        name: &str,
        size_gb: u32,
        data_center: &str,
    ) -> Result<VolumeView, ApiError> {
        let body = json!({
            "name": name,
            "size": size_gb,
            "dataCenter": data_center,
            // The card shows the standard price; left out, some places pick the dearer kind.
            "type": "STANDARD",
        });
        parse_volume(&self.runpod_json("POST", "/network-volumes", Some(&body), None)?)
    }

    pub fn delete_volume(&self, id: &str) -> Result<(), ApiError> {
        let id = validate_id(id)?;
        match self.runpod_empty("DELETE", &format!("/network-volumes/{id}"), None) {
            Ok(()) | Err(ApiError::NotFound) => Ok(()),
            Err(other) => Err(other),
        }
    }

    pub fn pod_bill(
        &self,
        pod_id: &str,
        from_unix: i64,
        to_unix: i64,
    ) -> Result<Option<f64>, ApiError> {
        let pod_id = validate_id(pod_id)?;
        let start = unix_to_rfc3339(from_unix).map_err(|e| ApiError::Rejected {
            status: 0,
            detail: e,
        })?;
        let end = unix_to_rfc3339(to_unix).map_err(|e| ApiError::Rejected {
            status: 0,
            detail: e,
        })?;
        let path = format!(
            "/billing/pods?podId={pod_id}&startTime={}&endTime={}",
            url_encode(&start),
            url_encode(&end)
        );
        let value = self.runpod_json("GET", &path, None, None)?;
        let Some(records) = value.get("records").and_then(Value::as_array) else {
            return Err(self.unclear_read("pod billing response was missing records"));
        };
        if records.is_empty() {
            return Ok(None);
        }
        let sum = records
            .iter()
            .filter_map(|r| r.get("totalAmount").and_then(Value::as_f64))
            .sum();
        Ok(Some(sum))
    }

    /// Size and version of a model: its newest version, or exactly `revision`.
    pub fn model_facts(&self, repo: &str, revision: &str) -> Result<ModelFacts, ApiError> {
        validate_hf_repo(repo).map_err(|msg| ApiError::Rejected {
            status: 0,
            detail: msg,
        })?;
        let exact = if revision.is_empty() {
            String::new()
        } else {
            format!("/revision/{}", validate_id(revision)?)
        };
        let url = format!("{}/api/models/{repo}{exact}?blobs=true", self.hub);
        let value = self.hub_json(&url)?;
        // Some show their files to everyone but hand them out only after signing in.
        let closed = |key: &str| match value.get(key) {
            Some(Value::Bool(closed)) => *closed,
            Some(Value::String(_)) => true,
            _ => false,
        };
        if ["gated", "private", "disabled"].into_iter().any(closed) {
            return Err(ApiError::Rejected {
                status: 0,
                detail: "This model is not open to everyone on Hugging Face, so the pod could not download it.".into(),
            });
        }
        let revision = value
            .get("sha")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let license = value
            .get("cardData")
            .and_then(|c| c.get("license"))
            .and_then(Value::as_str)
            .or_else(|| value.get("license").and_then(Value::as_str))
            .map(str::to_string);
        let Some(siblings) = value.get("siblings").and_then(Value::as_array) else {
            return Err(ApiError::Unclear(
                "Hugging Face did not list any model files".into(),
            ));
        };
        let name = |file: &Value| {
            file.get("rfilename")
                .and_then(Value::as_str)
                .map(str::to_string)
        };
        // An adapter is only a change to another model.
        let weights = |name: String| {
            let file = name.rsplit('/').next().unwrap_or(&name);
            file.ends_with(".safetensors") && !file.starts_with("adapter_")
        };
        if !siblings.iter().filter_map(name).any(weights) {
            // Nothing else is downloaded, so it could never load.
            return Err(ApiError::Rejected {
                status: 0,
                detail: "This model has no safetensors files of its own, so it can't run here. Pick another version of it.".into(),
            });
        }
        let mut bytes = 0u64;
        let mut files = 0u32;
        for sibling in siblings {
            if name(sibling).is_some_and(|name| NOT_FETCHED.iter().any(|end| name.ends_with(end))) {
                continue;
            }
            let Some(size) = sibling.get("size").and_then(Value::as_u64) else {
                return Err(ApiError::Unclear(
                    "Hugging Face did not give a size for every model file".into(),
                ));
            };
            bytes = bytes.saturating_add(size);
            files += 1;
        }
        let images = std::iter::once(&value["pipeline_tag"])
            .chain(value["tags"].as_array().into_iter().flatten())
            .any(|tag| matches!(tag.as_str(), Some("image-text-to-text" | "any-to-any")))
            || self.vision_config(repo, &revision);
        Ok(ModelFacts {
            repo: repo.to_string(),
            revision,
            bytes,
            files,
            images,
            license,
        })
    }

    // Optional, and served by the repo owner. Bound both the wait and the size.
    fn vision_config(&self, repo: &str, revision: &str) -> bool {
        if validate_id(revision).is_err() {
            return false;
        }
        let url = format!("{}/{repo}/resolve/{revision}/config.json", self.hub);
        let Ok(response) = self.agent.get(&url).timeout(Duration::from_secs(3)).call() else {
            return false;
        };
        response.status() == 200
            && serde_json::from_reader::<_, Value>(response.into_reader().take(1024 * 1024))
                .is_ok_and(|config| config["vision_config"].is_object())
    }

    /// Every item of a list, over all its pages. Half a list is an error: a missing pod looks gone.
    pub(super) fn pages<T>(
        &self,
        start_path: &str,
        key: &str,
        parse: impl Fn(&Value) -> Result<T, ApiError>,
    ) -> Result<Vec<T>, ApiError> {
        let mut items = Vec::new();
        let mut path = start_path.to_string();
        let broken = || self.unclear_read(&format!("the list of {key} was incomplete"));
        for _ in 0..200 {
            let value = self.runpod_json("GET", &path, None, None)?;
            for item in value
                .get(key)
                .and_then(Value::as_array)
                .ok_or_else(broken)?
            {
                items.push(parse(item)?);
            }
            let page = value.get("pagination").ok_or_else(broken)?;
            // A list cut short would look like "that pod is gone".
            if !page
                .get("hasNextPage")
                .and_then(Value::as_bool)
                .ok_or_else(broken)?
            {
                return Ok(items);
            }
            let cursor = page
                .get("nextCursor")
                .and_then(Value::as_str)
                .filter(|c| !c.is_empty())
                .ok_or_else(broken)?;
            let sep = if start_path.contains('?') { '&' } else { '?' };
            path = format!("{start_path}{sep}cursor={}", url_encode(cursor));
        }
        Err(broken())
    }

    pub(super) fn runpod_json(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        extra_headers: Option<&[(&str, &str)]>,
    ) -> Result<Value, ApiError> {
        let (_, value) = self.runpod_call(method, path, body, extra_headers.unwrap_or(&[]))?;
        Ok(value)
    }

    fn runpod_empty(&self, method: &str, path: &str, body: Option<&Value>) -> Result<(), ApiError> {
        let (status, _text) = self.runpod_raw(method, path, body, &[])?;
        debug_assert!((200..300).contains(&status));
        Ok(())
    }

    fn runpod_call(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        extra_headers: &[(&str, &str)],
    ) -> Result<(u16, Value), ApiError> {
        let (status, text) = self.runpod_raw(method, path, body, extra_headers)?;
        if !(200..300).contains(&status) {
            return Err(classify_error(method, path, status, &text, &self.key, None));
        }
        if text.is_empty() {
            return Ok((status, Value::Null));
        }
        serde_json::from_str(&text)
            .map(|value| (status, value))
            .map_err(|_| self.unclear_for_method(method, "success body was not JSON"))
    }

    fn runpod_raw(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        extra_headers: &[(&str, &str)],
    ) -> Result<(u16, String), ApiError> {
        if self.base == NO_RUNPOD_API {
            return Err(ApiError::Offline(
                "Runpod is off in this test run: it has no local test server.".into(),
            ));
        }
        let url = format!("{}{}", self.base, path);
        let write = matches!(method, "POST" | "DELETE" | "PATCH");
        let response = match self.send(method, &url, body, extra_headers, true) {
            // A clear no from Runpod is an answer, not a lost connection.
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            Err(error) => {
                return Err(if write {
                    ApiError::Unclear(redact(&self.key, &format!("network error: {error}")))
                } else {
                    ApiError::Offline(redact(&self.key, &format!("network error: {error}")))
                });
            }
        };
        let status = response.status();
        let retry_after = response.header("Retry-After").and_then(parse_retry_after);
        let mut text = String::new();
        if let Err(error) = response.into_reader().read_to_string(&mut text) {
            let msg = redact(&self.key, &format!("could not read response: {error}"));
            return Err(if (200..300).contains(&status) {
                self.unclear_for_method(method, &msg)
            } else if write {
                ApiError::Unclear(msg)
            } else {
                ApiError::Offline(msg)
            });
        }
        if !(200..300).contains(&status) {
            return Err(classify_error(
                method,
                path,
                status,
                &text,
                &self.key,
                retry_after,
            ));
        }
        Ok((status, text))
    }

    fn hub_json(&self, url: &str) -> Result<Value, ApiError> {
        if self.hub == NO_RUNPOD_API {
            return Err(ApiError::Offline(
                "Hugging Face is off in this test run: it has no local test server.".into(),
            ));
        }
        let response = match self.agent.get(url).call() {
            Ok(r) => r,
            Err(ureq::Error::Transport(error)) => {
                return Err(ApiError::Offline(format!("network error: {error}")));
            }
            Err(ureq::Error::Status(status, response)) => {
                let mut text = String::new();
                let _ = response.into_reader().read_to_string(&mut text);
                return Err(hub_error(status, &text));
            }
        };
        let status = response.status();
        let mut text = String::new();
        response
            .into_reader()
            .read_to_string(&mut text)
            .map_err(|e| ApiError::Unclear(format!("could not read Hugging Face response: {e}")))?;
        if !(200..300).contains(&status) {
            return Err(hub_error(status, &text));
        }
        serde_json::from_str(&text)
            .map_err(|_| ApiError::Unclear("Hugging Face success body was not JSON".into()))
    }

    #[allow(clippy::result_large_err)]
    fn send(
        &self,
        method: &str,
        url: &str,
        body: Option<&Value>,
        extra_headers: &[(&str, &str)],
        auth: bool,
    ) -> Result<ureq::Response, ureq::Error> {
        let mut request = self.agent.request(method, url);
        if auth {
            request = request.set("Authorization", &format!("Bearer {}", self.key));
        }
        request = request.set("Content-Type", "application/json");
        for (name, value) in extra_headers {
            request = request.set(name, value);
        }
        match body {
            Some(payload) => request.send_string(&payload.to_string()),
            None => request.call(),
        }
    }

    fn unclear_read(&self, detail: &str) -> ApiError {
        ApiError::Unclear(redact(&self.key, detail))
    }

    fn unclear_write(&self, detail: &str) -> ApiError {
        ApiError::Unclear(redact(&self.key, detail))
    }

    fn unclear_for_method(&self, method: &str, detail: &str) -> ApiError {
        let detail = redact(&self.key, detail);
        if matches!(method, "POST" | "DELETE" | "PATCH") {
            ApiError::Unclear(detail)
        } else {
            ApiError::Offline(detail)
        }
    }
}

pub fn new_pod_body(spec: &NewPod) -> Result<Value, String> {
    if spec.queue_until.is_some() && (spec.stop_at.is_some() || spec.run_once) {
        return Err("queue_until cannot be combined with stop_at or run_once".into());
    }
    if spec.stop_at.is_none() && spec.queue_until.is_none() {
        return Err("a pod needs stop_at or queue_until".into());
    }
    let mut body = Map::new();
    body.insert("name".into(), json!(spec.name));
    body.insert("image".into(), json!(spec.image));
    if !spec.args.is_empty() {
        // Replaces the image's own start command, so our script runs first.
        body.insert("entrypoint".into(), json!(spec.args));
    }
    if !spec.env.is_empty() {
        let mut env = Map::new();
        for (k, v) in &spec.env {
            env.insert(k.clone(), json!(v));
        }
        body.insert("env".into(), Value::Object(env));
    }
    body.insert("disk".into(), json!(spec.disk_gb));
    body.insert("ports".into(), json!(spec.ports));
    body.insert("cloud".into(), json!("SECURE"));
    body.insert("startSsh".into(), json!(false));
    body.insert("startJupyter".into(), json!(false));
    if !spec.data_center.is_empty() {
        body.insert("dataCenterIds".into(), json!([spec.data_center]));
    }
    match &spec.compute {
        Compute::Gpu {
            id,
            count,
            min_cuda,
        } => {
            let mut gpu = Map::new();
            gpu.insert("id".into(), json!(id));
            gpu.insert("count".into(), json!(count));
            if let Some(min) = min_cuda {
                gpu.insert("minCudaVersion".into(), json!(min));
            }
            body.insert("gpu".into(), Value::Object(gpu));
        }
        Compute::Cpu { id, vcpus } => {
            body.insert("cpu".into(), json!({ "id": id, "vcpuCount": vcpus }));
        }
    }
    if let Some((volume_id, mount_path)) = &spec.volume {
        body.insert(
            "mounts".into(),
            json!({ "network": [{ "volumeId": volume_id, "path": mount_path }] }),
        );
    }
    if let Some(unix) = spec.stop_at {
        body.insert(
            "stopAt".into(),
            json!(unix_to_rfc3339(unix).map_err(|e| e.to_string())?),
        );
    }
    if spec.run_once {
        body.insert(
            "restarts".into(),
            json!({ "policy": "NEVER", "terminateOnExit": true }),
        );
    }
    if let Some(until) = spec.queue_until {
        body.insert(
            "queue".into(),
            json!({ "expiresAt": unix_to_rfc3339(until).map_err(|e| e.to_string())? }),
        );
    }
    Ok(Value::Object(body))
}

fn validate_id(id: &str) -> Result<String, ApiError> {
    if id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && !id.is_empty()
    {
        Ok(id.to_string())
    } else {
        Err(ApiError::Rejected {
            status: 0,
            detail: "resource id has invalid characters".into(),
        })
    }
}

fn validate_hf_repo(repo: &str) -> Result<(), String> {
    let parts: Vec<_> = repo.split('/').collect();
    if parts.len() != 2 {
        return Err("model repo must be owner/name".into());
    }
    if parts.iter().any(|p| p.is_empty() || p.contains("..")) {
        return Err("model repo must be owner/name".into());
    }
    let ok = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    };
    if ok(parts[0]) && ok(parts[1]) {
        Ok(())
    } else {
        Err("model repo has invalid characters".into())
    }
}

fn parse_pod(value: &Value) -> Result<PodView, ApiError> {
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::Unclear("pod response was missing id".into()))?
        .to_string();
    let name = value
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let status = value
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let cost_hour = value.get("cost").and_then(Value::as_f64).unwrap_or(0.0);
    let started_at = value
        .get("startedAt")
        .and_then(Value::as_str)
        .and_then(rfc3339_to_unix);
    let stop_at = value
        .get("stopAt")
        .and_then(Value::as_str)
        .and_then(rfc3339_to_unix);
    let ssh = value
        .get("ssh")
        .and_then(|ssh| ssh.get("direct").and_then(parse_ssh_endpoint));
    let (gpu_use, gpu_memory) = value
        .get("runtime")
        .and_then(|r| r.get("gpus"))
        .and_then(Value::as_array)
        .map(|gpus| {
            let mut use_pct = Vec::new();
            let mut mem_pct = Vec::new();
            for gpu in gpus {
                use_pct.push(gpu.get("util").and_then(Value::as_u64).unwrap_or(0) as u32);
                mem_pct.push(gpu.get("memoryUtil").and_then(Value::as_u64).unwrap_or(0) as u32);
            }
            (use_pct, mem_pct)
        })
        .unwrap_or_default();
    let restarts = value
        .get("restarts")
        .and_then(|r| r.get("count"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    let last_exit = value
        .get("restarts")
        .and_then(|r| r.get("lastExitCode"))
        .and_then(json_i64);
    Ok(PodView {
        id,
        name,
        status,
        cost_hour,
        started_at,
        stop_at,
        ssh,
        gpu_use,
        gpu_memory,
        restarts,
        last_exit,
    })
}

fn parse_queued(value: &Value) -> Result<QueuedView, ApiError> {
    Ok(QueuedView {
        id: value
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::Unclear("queued pod response was missing id".into()))?
            .to_string(),
        name: value
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        status: value
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        pod_id: value
            .get("podId")
            .and_then(Value::as_str)
            .map(str::to_string),
        failure: value
            .get("failureReason")
            .filter(|v| !v.is_null())
            .map(json_to_plain),
    })
}

fn parse_volume(value: &Value) -> Result<VolumeView, ApiError> {
    Ok(VolumeView {
        id: value
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::Unclear("volume response was missing id".into()))?
            .to_string(),
        name: value
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        size_gb: value.get("size").and_then(Value::as_u64).unwrap_or(0) as u32,
        data_center: value
            .get("dataCenter")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    })
}

fn parse_ssh_endpoint(value: &Value) -> Option<(String, u16, String)> {
    let host = value.get("host").and_then(Value::as_str)?;
    let port = value.get("port").and_then(Value::as_u64)? as u16;
    let user = value.get("username").and_then(Value::as_str)?;
    Some((host.to_string(), port, user.to_string()))
}

fn push_place_stock(entry: &Value, out: &mut Vec<PlaceStock>) {
    if let (Some(id), Some(level)) = (
        entry.get("id").and_then(Value::as_str),
        entry.get("availability").and_then(Value::as_str),
    ) {
        out.push(PlaceStock {
            id: id.to_string(),
            stock: parse_stock(Some(level)),
        });
    }
}

fn parse_stock(level: Option<&str>) -> Stock {
    match level.unwrap_or("NONE") {
        "LOW" => Stock::Low,
        "MEDIUM" => Stock::Medium,
        "HIGH" => Stock::High,
        _ => Stock::None,
    }
}

fn json_to_plain(value: &Value) -> String {
    value
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| value.to_string())
}

fn classify_error(
    method: &str,
    path: &str,
    status: u16,
    body: &str,
    key: &str,
    retry_after: Option<u64>,
) -> ApiError {
    let write = matches!(method, "POST" | "DELETE" | "PATCH");
    let detail = error_detail(body);
    let detail = redact(key, &shorten(&detail));
    match status {
        401 | 403 => ApiError::Unauthorized(detail),
        404 => ApiError::NotFound,
        // At the account's own limit: asking again changes nothing.
        409 if at_account_limit(body) => ApiError::Rejected { status, detail },
        409 => ApiError::Conflict(detail),
        429 => ApiError::Busy {
            retry_after: retry_after.unwrap_or(10).min(120),
        },
        400 if method == "POST" && path == "/pods" && capacity_detail(&detail) => {
            ApiError::NoCapacity(detail)
        }
        400..=499 => ApiError::Rejected { status, detail },
        500..=599 if write => ApiError::Unclear(detail),
        500..=599 => ApiError::Offline(detail),
        _ if write => ApiError::Unclear(detail),
        _ => ApiError::Offline(detail),
    }
}

fn at_account_limit(body: &str) -> bool {
    let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let code = value.get("code").and_then(Value::as_str).unwrap_or("");
    code.contains("EXCEEDED") || code.contains("LIMIT")
}

fn hub_error(status: u16, body: &str) -> ApiError {
    let lower = body.to_ascii_lowercase();
    let msg = if status == 401 || status == 403 {
        if lower.contains("gated") {
            "this model is gated on Hugging Face".to_string()
        } else if lower.contains("private") {
            "this model is private on Hugging Face".to_string()
        } else {
            "Hugging Face refused access to this model".to_string()
        }
    } else if status == 404 {
        "this model was not found on Hugging Face".to_string()
    } else if lower.contains("disabled") {
        "this model is disabled on Hugging Face".to_string()
    } else {
        shorten(body)
    };
    ApiError::Unclear(msg)
}

fn capacity_detail(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    [
        "capacity",
        "availability",
        "no longer any instances",
        "not enough",
        "resources",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn error_detail(body: &str) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        if let Some(detail) = value.get("detail").and_then(Value::as_str) {
            return detail.to_string();
        }
    }
    body.to_string()
}

fn redact(key: &str, text: &str) -> String {
    if key.is_empty() {
        text.to_string()
    } else {
        text.replace(key, "[key]")
    }
}

fn shorten(text: &str) -> String {
    if text.chars().count() <= 300 {
        return text.to_string();
    }
    text.chars().take(300).collect()
}

fn unix_to_rfc3339(unix: i64) -> Result<String, String> {
    let dt =
        OffsetDateTime::from_unix_timestamp(unix).map_err(|e| format!("invalid unix time: {e}"))?;
    dt.format(&Rfc3339)
        .map_err(|e| format!("could not format time: {e}"))
}

fn rfc3339_to_unix(text: &str) -> Option<i64> {
    OffsetDateTime::parse(text, &Rfc3339)
        .ok()
        .map(|dt| dt.unix_timestamp())
}

fn json_i64(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| value.as_u64().map(|n| n as i64))
}

fn url_encode(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn parse_retry_after(value: &str) -> Option<u64> {
    value.trim().parse::<u64>().ok().map(|n| n.clamp(1, 120))
}

#[cfg(test)]
#[path = "api_tests.rs"]
mod tests;
