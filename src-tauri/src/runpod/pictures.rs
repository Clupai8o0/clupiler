//! The app chooses the exact files and graph. Only the picture settings come from a chat.
mod comfy;
mod output;

use super::types::{GpuChoice, Kind, ModelFacts, Phase, Run, Setup};
use super::{guard, unix_now, with_run, Link, Service};
use comfy::{Client, PollError};
use output::Target;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

pub(super) struct Model {
    repo: &'static str,
    name: &'static str,
    revision: &'static str,
    pub files: &'static [(&'static str, u64)],
    pub memory_gb: u32,
    workflow: fn(&Request) -> Value,
}

const MODELS: &[Model] = &[Model {
    repo: "Comfy-Org/Z-Image-Turbo",
    name: "Z-Image-Turbo",
    revision: "6fc90a3b1b653e935a0d175e260736de25b84df5",
    files: &[
        (
            "split_files/diffusion_models/z_image_turbo_bf16.safetensors",
            12_309_866_400,
        ),
        (
            "split_files/text_encoders/qwen_3_4b.safetensors",
            8_044_982_048,
        ),
        ("split_files/vae/ae.safetensors", 335_304_388),
    ],
    memory_gb: 16,
    workflow: z_image,
}];

pub(super) fn model(setup: &Setup) -> Result<&'static Model, String> {
    MODELS
        .iter()
        .find(|model| model.repo == setup.model && model.revision == setup.revision)
        .ok_or_else(|| "Choose a picture model and its exact version from Clupiler's list.".into())
}

impl Model {
    pub fn facts(&self) -> ModelFacts {
        ModelFacts {
            repo: self.repo.into(),
            revision: self.revision.into(),
            bytes: self.files.iter().map(|f| f.1).sum(),
            files: self.files.len() as u32,
            // This field describes vision input for chat models.
            images: false,
            license: Some("apache-2.0".into()),
        }
    }
}

pub(super) fn first_setup() -> Setup {
    let model = &MODELS[0];
    Setup {
        kind: Kind::Image,
        id: "z-image-turbo".into(),
        name: format!("{} (pictures)", model.name),
        model: model.repo.into(),
        revision: model.revision.into(),
        context_tokens: 0,
        args: vec![],
        gpus: [
            "NVIDIA GeForce RTX 4090",
            "NVIDIA RTX A5000",
            "NVIDIA GeForce RTX 5090",
            "NVIDIA L40S",
        ]
        .into_iter()
        .map(|id| GpuChoice {
            id: id.into(),
            count: 1,
            args: vec![],
        })
        .collect(),
        volume_gb: 50,
        temporary: true,
        max_minutes: 60,
        quiet_minutes: 10,
        limit_usd: 1.50,
    }
}

const MAX_SEED: u64 = (1 << 53) - 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    prompt: String,
    width: Option<u32>,
    height: Option<u32>,
    count: Option<u32>,
    seed: Option<u64>,
    name: Option<String>,
    folder: Option<String>,
}

impl Request {
    fn check(&self) -> Result<(), String> {
        if self.prompt.trim().is_empty() || self.prompt.chars().count() > 4000 {
            return Err("Give a picture prompt of 1 to 4,000 characters.".into());
        }
        for size in [self.width, self.height].into_iter().flatten() {
            if !(256..=2048).contains(&size) || size % 16 != 0 {
                return Err("Width and height must be multiples of 16 from 256 to 2,048.".into());
            }
        }
        if !(1..=8).contains(&self.count.unwrap_or(1)) {
            return Err("Ask for 1 to 8 pictures.".into());
        }
        if self.seed.is_some_and(|n| n > MAX_SEED) {
            return Err(format!("The seed must be between 0 and {MAX_SEED}."));
        }
        Ok(())
    }
}

fn z_image(request: &Request) -> Value {
    let seed = request
        .seed
        .unwrap_or_else(|| uuid::Uuid::new_v4().as_u128() as u64 & MAX_SEED);
    json!({
        "1": {"class_type": "UNETLoader", "inputs": {
            "unet_name": "z_image_turbo_bf16.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {
            "clip_name": "qwen_3_4b.safetensors", "type": "lumina2"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "ae.safetensors"}},
        "4": {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["1", 0], "shift": 3.0}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": request.prompt}},
        "6": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["5", 0]}},
        "7": {"class_type": "EmptySD3LatentImage", "inputs": {
            "width": request.width.unwrap_or(1024), "height": request.height.unwrap_or(1024),
            "batch_size": request.count.unwrap_or(1)}},
        "8": {"class_type": "KSampler", "inputs": {
            "seed": seed, "steps": 8, "cfg": 1.0, "sampler_name": "res_multistep",
            "scheduler": "simple", "denoise": 1.0, "model": ["4", 0],
            "positive": ["5", 0], "negative": ["6", 0], "latent_image": ["7", 0]}},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
        "10": {"class_type": "SaveImage", "inputs": {"images": ["9", 0], "filename_prefix": "Clupiler"}}
    })
}

const WAIT: Duration = Duration::from_secs(25);
const MAX_JOBS: usize = 64;
const NOT_READY: &str =
    "No ready picture run matches that id. Wait for it to be ready or use runpod.start with a picture setup.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Queued,
    Running,
    Done,
    Failed,
}

#[derive(Clone, Debug, Serialize)]
pub struct Answer {
    job: String,
    state: State,
    files: Vec<PathBuf>,
    ahead: usize,
    why: Option<String>,
    /// How often in a row ComfyUI had it neither waiting nor done.
    #[serde(skip)]
    missing: u8,
}

impl Answer {
    fn queued(id: String) -> Self {
        Self {
            job: id,
            state: State::Queued,
            files: vec![],
            ahead: 0,
            why: None,
            missing: 0,
        }
    }

    fn finished(&self) -> bool {
        matches!(self.state, State::Done | State::Failed)
    }

    fn fail(&mut self, why: &str) {
        self.state = State::Failed;
        self.ahead = 0;
        self.why = Some(why.chars().take(300).collect());
    }
}

struct Job {
    run: String,
    id: String,
    target: Target,
    count: usize,
    progress: Mutex<Progress>,
}

struct Progress {
    prompt: String,
    answer: Answer,
}

#[derive(Default)]
pub(super) struct Jobs {
    links: Mutex<HashMap<String, Weak<Link>>>,
    jobs: Mutex<VecDeque<Arc<Job>>>,
}

fn ready(run: &Run) -> bool {
    run.phase == Phase::Ready && run.quote.setup.kind == Kind::Image && run.stop_wanted.is_none()
}

fn ready_model(service: &Service, id: &str) -> Result<&'static Model, String> {
    let store = service.shared.get();
    let run = store
        .runs
        .iter()
        .find(|r| r.id == id && ready(r))
        .ok_or(NOT_READY)?;
    model(&run.quote.setup)
}

impl Jobs {
    pub fn connect(&self, run: &str, link: &Arc<Link>) {
        guard(&self.links).insert(run.into(), Arc::downgrade(link));
    }

    pub fn forget(&self, run: &str) {
        guard(&self.links).remove(run);
        guard(&self.jobs).retain(|job| job.run != run);
    }

    // Never trust a port left in the store after the app or ssh exited.
    pub fn port(&self, run: &str) -> Result<u16, String> {
        guard(&self.links)
            .get(run)
            .and_then(Weak::upgrade)
            .filter(|link| link.alive())
            .map(|link| link.port)
            .ok_or_else(|| {
                "The connection to ComfyUI is down. Try again when it reconnects.".into()
            })
    }

    fn reserve(&self, job: &Arc<Job>) -> Result<(), String> {
        let mut jobs = guard(&self.jobs);
        if jobs.len() >= MAX_JOBS {
            let at = jobs
                .iter()
                .position(|j| j.progress.try_lock().is_ok_and(|p| p.answer.finished()))
                .ok_or("Too many pictures are still pending. Ask for their results first.")?;
            jobs.remove(at);
        }
        jobs.push_back(job.clone());
        Ok(())
    }

    pub fn submit(
        &self,
        service: &Service,
        run: &str,
        request: Request,
        root: &Path,
    ) -> Result<Answer, String> {
        let until = Instant::now() + WAIT;
        let model = ready_model(service, run)?;
        self.port(run)?;
        request.check()?;
        let target = Target::new(
            root,
            request.folder.as_deref().unwrap_or("pictures"),
            request.name.as_deref().unwrap_or("picture"),
        )?;
        // Local ids keep targets private even if the pod reuses a prompt id.
        let id = uuid::Uuid::new_v4().simple().to_string();
        let job = Arc::new(Job {
            run: run.into(),
            target,
            count: request.count.unwrap_or(1) as usize,
            id: id.clone(),
            progress: Mutex::new(Progress {
                prompt: String::new(),
                answer: Answer::queued(id),
            }),
        });
        self.reserve(&job)?;
        let client = Client::new(self, run, until);
        {
            let mut progress = guard(&job.progress);
            // Wake the supervisor before posting, even for a very short job.
            let start = with_run(service, run, |run, _| {
                if !ready(run) {
                    return Err(NOT_READY.into());
                }
                run.last_active = unix_now();
                Ok(())
            })
            .and_then(|_| client.prompt((model.workflow)(&request)));
            match start {
                Ok(prompt) => progress.prompt = prompt,
                Err(why) => progress.answer.fail(&why),
            }
        }
        Ok(self.wait(&job, until))
    }

    pub fn result(&self, service: &Service, run: &str, id: &str) -> Result<Answer, String> {
        let until = Instant::now() + WAIT;
        ready_model(service, run)?;
        let job = guard(&self.jobs)
            .iter()
            .find(|j| j.run == run && j.id == id)
            .cloned();
        let Some(job) = job else {
            let mut answer = Answer::queued(id.into());
            answer.fail("That picture job is no longer here. Ask for the picture again.");
            return Ok(answer);
        };
        Ok(self.wait(&job, until))
    }

    fn wait(&self, job: &Job, until: Instant) -> Answer {
        let client = Client::new(self, &job.run, until);
        let mut last = Answer::queued(job.id.clone());
        loop {
            // Serialise only a single job's reads and saves. A second caller has
            // its own deadline and sees the same completed file list.
            if let Ok(mut progress) = job.progress.try_lock() {
                let Progress { prompt, answer } = &mut *progress;
                if answer.finished() || Instant::now() >= until {
                    return answer.clone();
                }
                match job.poll(&client, prompt, answer) {
                    Ok(()) => {}
                    Err(PollError::Failed(why)) => answer.fail(&why),
                    Err(PollError::Retry(why)) => {
                        let mut pending = answer.clone();
                        if Instant::now() < until {
                            pending.why = Some(why);
                        }
                        return pending;
                    }
                }
                last = answer.clone();
            }
            let left = until.saturating_duration_since(Instant::now());
            if last.finished() || left < Duration::from_millis(100) {
                return last;
            }
            std::thread::sleep(left.min(Duration::from_millis(500)));
        }
    }
}

impl Job {
    fn poll(&self, client: &Client, prompt: &str, answer: &mut Answer) -> Result<(), PollError> {
        let Some(images) = client.poll(prompt, answer)? else {
            return Ok(());
        };
        if images.len() != self.count {
            return Err("ComfyUI returned the wrong number of pictures.".into());
        }
        answer.state = State::Running;
        for image in &images[answer.files.len()..] {
            let bytes = client.view(image)?;
            answer.files.push(self.target.save(&bytes)?);
        }
        answer.state = State::Done;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
