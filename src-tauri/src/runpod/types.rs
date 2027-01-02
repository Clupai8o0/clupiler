//! Shared shapes of the Runpod feature. The window's copy is `src/features/runpod/model/runpodApi.ts`.
//! Times are Unix seconds. Money is US dollars.
use serde::{Deserialize, Serialize};

/// What to rent, in the order to try. `id` is Runpod's GPU type id.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GpuChoice {
    pub id: String,
    pub count: u32,
    /// Extra vLLM flags only this GPU needs.
    #[serde(default)]
    pub args: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    #[default]
    Text,
    Image,
}

/// A setup the user can save and start again.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Setup {
    #[serde(default)]
    pub kind: Kind,
    #[serde(default)]
    pub id: String,
    pub name: String,
    /// Hugging Face repo, `owner/name`.
    pub model: String,
    /// The exact commit. Empty in a proposal: the quote fills it in.
    #[serde(default)]
    pub revision: String,
    pub context_tokens: u32,
    /// vLLM flags for every GPU. Checked against an allowlist.
    #[serde(default)]
    pub args: Vec<String>,
    pub gpus: Vec<GpuChoice>,
    /// GB of network volume for the model. 0 in a proposal: the quote picks a size that fits.
    pub volume_gb: u32,
    /// Nothing is kept: the GPU pod downloads the model to its own disk, which goes away with it.
    #[serde(default)]
    pub temporary: bool,
    /// Longest time on, in minutes.
    pub max_minutes: u32,
    /// Turn off after this many minutes without use.
    pub quiet_minutes: u32,
    pub limit_usd: f64,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Stock {
    None,
    Low,
    Medium,
    High,
}

/// A GPU as Runpod sells it now (Secure Cloud only).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GpuOffer {
    pub id: String,
    pub name: String,
    pub memory_gb: u32,
    pub max_count: u32,
    /// Dollars per GPU per hour.
    pub price_hour: f64,
    pub stock: Stock,
    /// Data centers that have it, with the stock there.
    pub data_centers: Vec<DataCenterStock>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DataCenterStock {
    pub id: String,
    pub stock: Stock,
}

/// A place, as far as this feature cares.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub id: String,
    pub name: String,
    /// Standard network volumes can be made here.
    pub volumes: bool,
    pub volume_gb_month: f64,
    /// Container disk of a running pod, dollars per GB per month.
    pub disk_gb_month: f64,
    pub gpus: Vec<PlaceStock>,
    pub cpus: Vec<PlaceStock>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlaceStock {
    pub id: String,
    pub stock: Stock,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CpuOffer {
    pub id: String,
    pub name: String,
    /// Dollars per vCPU per hour.
    pub price_vcpu_hour: f64,
    pub max_disk_gb_per_vcpu: f64,
}

/// Facts about a model from Hugging Face.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelFacts {
    pub repo: String,
    pub revision: String,
    pub bytes: u64,
    pub files: u32,
    pub images: bool,
    pub license: Option<String>,
}

/// The cost card. Start takes its id, never raw numbers from the window.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Quote {
    pub id: String,
    /// The chat that asked, or None for a card made by an older build.
    #[serde(default)]
    pub chat: Option<String>,
    pub made_at: i64,
    pub expires_at: i64,
    pub setup: Setup,
    /// Index into `setup.gpus`.
    pub gpu_index: usize,
    pub gpu_name: String,
    pub gpu_memory_gb: u32,
    pub stock: Stock,
    /// Empty for a temporary run: nothing ties it to a place, so Runpod picks one.
    pub data_center: String,
    pub model_bytes: u64,
    #[serde(default)]
    pub images: bool,
    /// Our volume that already holds this model, when there is one.
    pub volume_id: Option<String>,
    pub needs_download: bool,
    /// All GPUs together, dollars per hour.
    pub gpu_hour: f64,
    /// Container disk while the GPU pod runs, dollars per hour.
    pub disk_hour: f64,
    pub download_hour: f64,
    pub storage_month: f64,
    /// Minutes until ready, low and high guess.
    pub ready_minutes: (u32, u32),
    /// Pods only, for the full time. Storage is shown apart because it goes on.
    pub estimate_usd: f64,
    pub limit_usd: f64,
    /// Minutes of GPU time the limit pays for, at most `max_minutes`.
    pub limit_minutes: u32,
    pub warnings: Vec<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Storage,
    Downloading,
    WaitingGpu,
    /// The GPU is sold out; the user picks what to do. Nothing is on.
    NoStock,
    /// In Runpod's own queue.
    Queued,
    Starting,
    Loading,
    Ready,
    Stopping,
    Stopped,
    Failed,
}

impl Phase {
    /// The run is over and nothing of it is on.
    pub fn over(self) -> bool {
        matches!(self, Phase::Stopped | Phase::Failed)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Step {
    Storage,
    Downloading,
    WaitingGpu,
    Queued,
    Starting,
    Loading,
    Ready,
    Stopping,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StepAt {
    pub step: Step,
    pub at: i64,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum StopReason {
    User,
    Quiet,
    Time,
    Limit,
    /// Runpod stopped it (the lease ran out, or outside Clupiler).
    Runpod,
    Failed,
}

/// One pod we asked Runpod for. Saved before the create call.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PodRecord {
    /// The exact name in the create call: how a crash finds the pod again.
    pub name: String,
    pub id: Option<String>,
    pub kind: PodKind,
    pub asked_at: i64,
    /// The newest create call for it.
    #[serde(default)]
    pub tried_at: i64,
    /// When Runpod confirmed it is gone or stopped.
    pub ended_at: Option<i64>,
    /// Dollars per hour, compute and container disk.
    pub rate: f64,
    pub stop_at: Option<i64>,
    /// What it cost before `rate` last changed, and when that was.
    #[serde(default)]
    pub paid: f64,
    #[serde(default)]
    pub rate_from: Option<i64>,
    /// Turned up after it was given up on: only counted and removed, never used.
    #[serde(default)]
    pub late: bool,
    /// Runpod said it is gone. `ended_at` alone can also be a guess.
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PodKind {
    Download,
    Gpu,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Live {
    pub at: i64,
    pub running: u32,
    pub waiting: u32,
    pub tokens_per_second: f64,
    /// Percent, one per GPU.
    pub gpu_use: Vec<u32>,
    pub gpu_memory: Vec<u32>,
    pub cache_use: Option<f64>,
    /// The connection to the pod works right now.
    pub linked: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Budget {
    pub id: String,
    pub account: String,
    pub amount_usd: f64,
    pub set_at: i64,
    /// The part already spent by runs no longer in the history.
    pub settled_usd: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BudgetView {
    pub amount_usd: f64,
    pub used_usd: f64,
    pub left_usd: f64,
    pub set_at: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Together {
    pub limit_usd: f64,
    pub used_usd: f64,
    pub left_usd: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AskVolume {
    pub id: String,
    pub name: String,
    pub month_usd: f64,
    pub models: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AskKind {
    #[default]
    Extend,
    Budget,
    Together,
    Delete,
    Key,
    Forget,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub id: String,
    pub chat: String,
    #[serde(default)]
    pub kind: AskKind,
    pub made_at: i64,
    pub expires_at: i64,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub add_minutes: u32,
    #[serde(default)]
    pub limit_usd: f64,
    #[serde(default)]
    pub volume: Option<AskVolume>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartAnswer {
    pub started: bool,
    pub run_id: Option<String>,
    pub why: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtendAnswer {
    pub done: bool,
    pub ask_id: Option<String>,
    pub why: Option<String>,
}

/// One start of a setup, from the cost card to the end.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    #[serde(default)]
    pub local_port: Option<u16>,
    /// Filled in for a snapshot only.
    #[serde(default, skip_deserializing)]
    pub local_url: Option<String>,
    #[serde(default)]
    pub self_stop_proven: bool,
    /// A grant for a raise alone doesn't allow the agent to add time for free.
    #[serde(default)]
    pub started_by_budget: bool,
    /// A live run from the single-run app still uses its original Keychain slot.
    #[serde(default)]
    pub legacy_model_key: bool,
    #[serde(default)]
    pub chat: Option<String>,
    /// The part of the limit granted by the agent budget.
    #[serde(default)]
    pub agent_usd: f64,
    #[serde(default)]
    pub budget_id: Option<String>,
    /// A pod was asked for and never seen, so what it cost is not known.
    #[serde(default)]
    pub unseen: bool,
    #[serde(default)]
    pub told: bool,
    pub quote: Quote,
    pub phase: Phase,
    #[serde(default)]
    pub steps: Vec<StepAt>,
    /// When the phase began.
    pub since: i64,
    pub started_at: i64,
    pub ready_at: Option<i64>,
    pub ended_at: Option<i64>,
    /// The time allowed by a click or the budget.
    pub end_by: i64,
    pub limit_usd: f64,
    /// Last use or loading step seen.
    pub last_active: i64,
    pub pods: Vec<PodRecord>,
    pub queued_id: Option<String>,
    /// The name of a pod in Runpod's queue, saved before asking.
    #[serde(default)]
    pub queued_name: Option<String>,
    /// Someone or some limit wants it off. The supervisor acts on it.
    #[serde(default)]
    pub stop_wanted: Option<StopReason>,
    /// 0 to 1 while downloading.
    pub progress: Option<f64>,
    /// 0 to 1 while loading the weights into GPU memory.
    #[serde(default)]
    pub loaded: Option<f64>,
    #[serde(default)]
    pub warming: bool,
    pub stop_reason: Option<StopReason>,
    /// Plain words for the user: what went wrong, or what is happening now.
    pub note: Option<String>,
    /// Tail of the pod's own log after a failure.
    pub log: Option<String>,
    pub live: Live,
    pub spent_usd: f64,
    /// When the spending limit turns it off at today's rate. Worked out for each snapshot.
    #[serde(default)]
    pub limit_at: Option<i64>,
    /// When it turns off if nobody uses it.
    pub off_at: Option<i64>,
    /// What `off_at` comes from: no use, the time or the limit.
    #[serde(default)]
    pub off_why: Option<StopReason>,
    /// When the queue was last asked for a place.
    #[serde(default)]
    pub queue_asked: Option<i64>,
}

impl Run {
    pub fn model_key_name(&self) -> String {
        if self.legacy_model_key {
            super::store::MODEL_KEY.into()
        } else {
            super::store::model_key(&self.id)
        }
    }

    pub fn new(id: String, quote: Quote, now: i64) -> Self {
        let mut run = Self {
            id,
            local_port: None,
            local_url: None,
            self_stop_proven: false,
            started_by_budget: false,
            legacy_model_key: false,
            chat: quote.chat.clone(),
            agent_usd: 0.0,
            budget_id: None,
            unseen: false,
            told: false,
            phase: Phase::Storage,
            steps: vec![],
            since: now,
            started_at: now,
            ready_at: None,
            ended_at: None,
            end_by: now + i64::from(quote.setup.max_minutes) * 60,
            limit_usd: quote.limit_usd,
            last_active: now,
            pods: vec![],
            queued_id: None,
            queued_name: None,
            stop_wanted: None,
            progress: None,
            loaded: None,
            warming: false,
            stop_reason: None,
            note: None,
            log: None,
            live: Live::default(),
            spent_usd: 0.0,
            limit_at: None,
            off_at: None,
            off_why: None,
            queue_asked: None,
            quote,
        };
        run.set_phase(Phase::Storage, now);
        run
    }

    /// A temporary download shares the Loading phase but has its own start time.
    pub fn set_phase(&mut self, phase: Phase, since: i64) {
        self.phase = phase;
        self.since = since;
        if phase != Phase::Loading || self.progress.is_some() {
            self.loaded = None;
            self.warming = false;
        }
        let step = match phase {
            Phase::Storage => Step::Storage,
            Phase::Downloading => Step::Downloading,
            Phase::WaitingGpu | Phase::NoStock => Step::WaitingGpu,
            Phase::Queued => Step::Queued,
            Phase::Starting => Step::Starting,
            Phase::Loading if self.progress.is_some() => Step::Downloading,
            Phase::Loading => Step::Loading,
            Phase::Ready => Step::Ready,
            Phase::Stopping => Step::Stopping,
            Phase::Stopped | Phase::Failed => return,
        };
        // The link can open before the download. The pod can also correct our load time.
        if matches!(step, Step::Downloading | Step::Loading)
            && self.steps.last().is_some_and(|s| s.step == Step::Loading)
        {
            self.steps.pop();
        }
        if self.steps.last().is_some_and(|s| s.step == step) {
            return;
        }
        // After a lost answer we may have first seen the GPU after loading began.
        for earlier in self.steps.iter_mut().rev().take_while(|s| s.at > since) {
            earlier.at = since;
        }
        self.steps.push(StepAt { step, at: since });
        self.steps.drain(..self.steps.len().saturating_sub(32));
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Volume {
    pub id: String,
    pub name: String,
    pub size_gb: u32,
    pub data_center: String,
    pub month_usd: f64,
    /// `repo@revision` of every finished download on it.
    pub models: Vec<String>,
    /// On another Runpod account than the key that is saved now.
    pub elsewhere: bool,
}

/// A pod on the account that Clupiler did not make. Shown, never touched.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UnknownPod {
    pub id: String,
    pub name: String,
    pub status: String,
    pub cost_hour: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    /// Goes up with every snapshot, so a late one is never shown over a newer one.
    pub rev: u64,
    pub has_key: bool,
    pub balance_usd: Option<f64>,
    pub quotes: Vec<Quote>,
    pub asks: Vec<Ask>,
    pub budget: Option<BudgetView>,
    pub together: Together,
    pub runs: Vec<Run>,
    /// Newest first, at most 20.
    pub past: Vec<Run>,
    pub setups: Vec<Setup>,
    pub volumes: Vec<Volume>,
    pub unknown: Vec<UnknownPod>,
    pub unknown_at: i64,
    /// A pod has shown that it can set its own stop time.
    pub self_stop_proven: bool,
    /// Runpod could not be reached or refused the key.
    pub problem: Option<String>,
    pub now: i64,
}
