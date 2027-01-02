//! What runs inside a rented pod: the fixed images, start scripts and environment.
use super::pictures;
use super::types::{GpuChoice, Kind, Quote, Setup};

/// Pinned by digest: a moved tag must never change what runs next to the model key.
pub const SERVE_IMAGE: &str = "vllm/vllm-openai:v0.36.0@sha256:690e6f539ad5745f0637f6eb0aff180733778e80c3a15fbed66952b131456aa2";
pub const COMFY_IMAGE: &str = "runpod/comfyui:4.3.0-rc.362-comfyuiv0.49.0-cuda13.0@sha256:99f447bbc7e093075b301c6a37f13140306d6edf349ebad5b58ad7f61ec86703";
pub const DOWNLOAD_IMAGE: &str =
    "python:3.13-slim@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f";
/// The serving image is built for CUDA 13.
pub const MIN_CUDA: &str = "13.0";
pub const VOLUME_PATH: &str = "/workspace";
pub const SERVE_DISK_GB: u32 = 40;
pub const COMFY_DISK_GB: u32 = 20;
pub const DOWNLOAD_DISK_GB: u32 = 10;
pub const DOWNLOAD_VCPUS: u32 = 4;
/// Both servers listen only on the pod's own localhost.
pub const REMOTE_PORT: u16 = 8000;

const DOWNLOAD: &str = concat!(
    include_str!("pod/common.sh"),
    include_str!("pod/fetch.sh"),
    include_str!("pod/download.sh")
);
const SERVE: &str = concat!(
    include_str!("pod/common.sh"),
    include_str!("pod/fetch.sh"),
    include_str!("pod/connect.sh"),
    include_str!("pod/serve.sh")
);
const COMFY: &str = concat!(
    include_str!("pod/common.sh"),
    include_str!("pod/fetch.sh"),
    include_str!("pod/connect.sh"),
    include_str!("pod/comfy.sh")
);

pub const ASK_STATUS: &[&str] = &["bash", "/clupiler/ask.sh", "clupiler-status"];
pub const ASK_HOST_KEY: &[&str] = &["bash", "/clupiler/ask.sh", "clupiler-host-key"];
pub const ASK_LOG: &[&str] = &["bash", "/clupiler/ask.sh", "clupiler-log"];

/// The model and a little room, in GB.
pub fn room_for(bytes: u64) -> u32 {
    (bytes as f64 / 1e9 * 1.05).ceil() as u32
}

pub fn serve_disk_gb(setup: &Setup, model_bytes: u64) -> u32 {
    let disk = match setup.kind {
        Kind::Text => SERVE_DISK_GB,
        Kind::Image => COMFY_DISK_GB,
    };
    if setup.temporary {
        disk.saturating_add(room_for(model_bytes))
    } else {
        disk
    }
}

/// The name chats use for the model: the repo's own name.
pub fn served_name(setup: &Setup) -> String {
    setup
        .model
        .rsplit('/')
        .next()
        .unwrap_or("model")
        .to_string()
}

pub fn accepts_images(quote: &Quote) -> bool {
    let setup = &quote.setup;
    setup.kind == Kind::Text
        && quote.images
        && setup
            .gpus
            .get(quote.gpu_index)
            .is_some_and(|gpu| !disables_images(&setup.args) && !disables_images(&gpu.args))
}

fn disables_images(args: &[String]) -> bool {
    args.iter().enumerate().any(|(i, arg)| {
        let (flag, value) = arg
            .split_once('=')
            .unwrap_or_else(|| (arg, args.get(i + 1).map_or("", String::as_str)));
        match flag.replace('_', "-").as_str() {
            "--language-model-only" => true,
            "--limit-mm-per-prompt" => {
                if let Ok(limits) = serde_json::from_str::<serde_json::Value>(value) {
                    let image = &limits["image"];
                    image == 0 || image["count"] == 0
                } else {
                    // Older vLLM versions use image=0,video=1.
                    value.split(',').any(|pair| pair.trim() == "image=0")
                }
            }
            _ => false,
        }
    })
}

pub fn model_key(setup: &Setup) -> String {
    format!("{}@{}", setup.model, setup.revision)
}

pub fn model_dir(setup: &Setup) -> String {
    format!(
        "{VOLUME_PATH}/models/{}/{}",
        setup.model.replace('/', "--"),
        setup.revision
    )
}

pub fn download_command() -> Vec<String> {
    vec!["bash".into(), "-c".into(), DOWNLOAD.into()]
}

pub fn serve_command() -> Vec<String> {
    vec!["bash".into(), "-c".into(), SERVE.into()]
}

pub fn comfy_command() -> Vec<String> {
    vec!["bash".into(), "-c".into(), COMFY.into()]
}

pub fn download_env(setup: &Setup) -> Result<Vec<(String, String)>, String> {
    let mut env = vec![
        ("CL_MODEL".into(), setup.model.clone()),
        ("CL_REVISION".into(), setup.revision.clone()),
        ("CL_DIR".into(), model_dir(setup)),
    ];
    if setup.kind == Kind::Image {
        let files: Vec<_> = pictures::model(setup)?.files.iter().map(|f| f.0).collect();
        env.push(("CL_FILES".into(), serde_json::json!(files).to_string()));
    }
    Ok(env)
}

/// A pod from the queue has no stop time yet, so it gives itself one.
pub struct Guard {
    pub minutes: i64,
    /// Never more than this many minutes since Runpod started it.
    pub most: i64,
    /// The price an hour on the cost card. A dearer pod turns itself off.
    pub rate: f64,
}

pub fn serve_env(
    setup: &Setup,
    gpu: &GpuChoice,
    public_key: &str,
    model_secret: Option<String>,
    guard: Option<Guard>,
) -> Result<Vec<(String, String)>, String> {
    let mut env = vec![("PUBLIC_KEY".into(), public_key.trim().into())];
    if setup.kind == Kind::Text {
        let args: Vec<_> = setup.args.iter().chain(&gpu.args).collect();
        env.extend([
            ("CL_NAME".into(), served_name(setup)),
            ("CL_CONTEXT".into(), setup.context_tokens.to_string()),
            ("CL_ARGS".into(), serde_json::json!(args).to_string()),
            (
                "VLLM_API_KEY".into(),
                model_secret.ok_or("Missing model key")?,
            ),
        ]);
    }
    if setup.temporary {
        env.push(("CL_FETCH".into(), "1".into()));
        env.extend(download_env(setup)?);
    } else {
        env.push(("CL_DIR".into(), model_dir(setup)));
    }
    if let Some(guard) = guard {
        env.push(("CL_GUARD".into(), guard.minutes.to_string()));
        env.push(("CL_GUARD_MOST".into(), guard.most.to_string()));
        env.push(("CL_GUARD_RATE".into(), format!("{:.4}", guard.rate)));
    }
    Ok(env)
}

/// `ssh-ed25519 AAAA…` and nothing else, or the pod's answer is not used.
pub fn clean_host_key(answer: &str) -> Option<String> {
    let mut parts = answer.split_whitespace();
    let (kind, data) = (parts.next()?, parts.next()?);
    (kind == "ssh-ed25519"
        && parts.next().is_none()
        && (60..=100).contains(&data.len())
        && data
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')))
    .then(|| format!("{kind} {data}"))
}
