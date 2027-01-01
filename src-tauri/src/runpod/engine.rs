//! The supervisor: the only code that creates, keeps or removes a pod.
//! Each `step` does one round for the current run and says when to come back.
//! The window can only leave wishes in the store; this code checks every limit itself.
use super::api::{ApiError, Compute, Created, ExecOut, NewPod, PodView, QueuedView, VolumeView};
use super::pod;
use super::rules::{self, Metrics, Prices};
use super::store::{self, OwnVolume, Store};
use super::types::*;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const START_TIMEOUT: i64 = 25 * 60;
const LOAD_TIMEOUT: i64 = 45 * 60;
const STALL_TIMEOUT: i64 = 15 * 60;
/// How long a create call without an answer may still turn into a pod.
const SETTLE: i64 = 90;
const MAX_DOWNLOAD_PODS: usize = 3;
/// A GPU is not worth renting for less than this before the limit.
const MIN_LEFT: i64 = 10 * 60;
/// What a pod from the queue gives itself when no one else is there yet.
const QUEUE_GUARD_MINUTES: i64 = 20;
pub const QUEUE_WAIT: i64 = 12 * 3600;

/// Everything outside this file, so tests can play Runpod, the pod and the clock.
pub trait World: Send {
    fn now(&self) -> i64;
    fn pods(&self) -> Result<Vec<PodView>, ApiError>;
    fn pod(&self, id: &str) -> Result<PodView, ApiError>;
    fn create_pod(&self, pod: &NewPod) -> Result<Created, ApiError>;
    fn set_stop_at(&self, id: &str, at: i64) -> Result<(), ApiError>;
    fn delete_pod(&self, id: &str) -> Result<(), ApiError>;
    fn exec(&self, id: &str, command: &[&str]) -> Result<ExecOut, ApiError>;
    fn find_queued(&self, name: &str) -> Result<Vec<QueuedView>, ApiError>;
    fn queued(&self, id: &str) -> Result<QueuedView, ApiError>;
    fn cancel_queued(&self, id: &str) -> Result<(), ApiError>;
    fn volumes(&self) -> Result<Vec<VolumeView>, ApiError>;
    fn create_volume(&self, name: &str, gb: u32, place: &str) -> Result<VolumeView, ApiError>;
    fn prices(&self, quote: &Quote) -> Result<Prices, ApiError>;
    fn public_key(&self, run: &str) -> Result<String, String>;
    fn model_secret(&self) -> Result<String, String>;
    fn open_link(
        &mut self,
        run: &str,
        ssh: &(String, u16, String),
        host_key: &str,
    ) -> Result<(), String>;
    fn link_alive(&mut self) -> bool;
    fn close_link(&mut self);
    fn healthy(&self) -> bool;
    fn metrics(&self) -> Option<String>;
    fn forget_run(&self, run: &str);
}

/// The store in memory and on disk. A change that can't be saved is not made.
#[derive(Clone)]
pub struct Shared {
    pub path: PathBuf,
    inner: Arc<Mutex<Store>>,
}

impl Shared {
    pub fn open(path: PathBuf) -> Result<Self, String> {
        let store = store::read(&path)?;
        Ok(Self {
            path,
            inner: Arc::new(Mutex::new(store)),
        })
    }

    pub fn get(&self) -> Store {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn change<T>(
        &self,
        edit: impl FnOnce(&mut Store) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut store = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = store.clone();
        let value = edit(&mut next)?;
        if next != *store {
            store::write(&self.path, &next)?;
            *store = next;
        }
        Ok(value)
    }

    /// For readings that change every few seconds and may be lost in a crash.
    fn note_live(&self, run_id: &str, edit: impl FnOnce(&mut Run)) {
        let mut store = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(run) = store.run.as_mut().filter(|run| run.id == run_id) {
            edit(run);
        }
    }
}

pub struct Engine<W: World> {
    pub world: W,
    pub shared: Shared,
    pub problem: Option<String>,
    /// Readings come faster while someone looks at the page.
    pub watched: bool,
    metrics: Option<(Metrics, i64)>,
    download: Option<(u64, i64)>,
    view: Option<(PodView, i64)>,
}

/// Why a round ended early.
enum Halt {
    /// Try again next round; nothing is lost.
    Later(String),
    /// This run can't go on.
    Fail(String),
}

impl From<ApiError> for Halt {
    fn from(error: ApiError) -> Self {
        match error {
            ApiError::Rejected { .. } => Halt::Fail(error.to_string()),
            _ => Halt::Later(error.to_string()),
        }
    }
}

type Step<T = ()> = Result<T, Halt>;

fn save(error: String) -> Halt {
    Halt::Later(error)
}

fn went_up(what: &str, said: f64, now: f64, per: &str) -> Halt {
    Halt::Fail(format!(
        "{what} went up from ${said:.2} to ${now:.2} {per}, so it was not started. Make a new cost card."
    ))
}

fn gone(status: &str) -> bool {
    matches!(status, "EXITED" | "ERROR" | "TERMINATED")
}

impl<W: World> Engine<W> {
    pub fn new(world: W, shared: Shared) -> Self {
        Self {
            world,
            shared,
            problem: None,
            watched: false,
            metrics: None,
            download: None,
            view: None,
        }
    }

    fn run(&self) -> Option<Run> {
        self.shared.get().run.filter(|run| !run.phase.over())
    }

    fn edit(&self, run_id: &str, edit: impl FnOnce(&mut Run)) -> Step {
        self.shared
            .change(|store| {
                let run = store
                    .run
                    .as_mut()
                    .filter(|run| run.id == run_id)
                    .ok_or("The run is no longer there")?;
                edit(run);
                Ok(())
            })
            .map_err(save)
    }

    fn enter(&mut self, run: &Run, phase: Phase, note: Option<String>) -> Step {
        let now = self.world.now();
        self.edit(&run.id, |run| {
            run.phase = phase;
            run.since = now;
            run.last_active = now;
            run.note = note;
            run.progress = None;
        })
    }

    /// One round. Returns the seconds until the next one, or None when there is nothing to watch.
    pub fn step(&mut self) -> Option<u64> {
        let Some(run) = self.run() else {
            self.world.close_link();
            self.metrics = None;
            self.view = None;
            return None;
        };
        let before = run.phase;
        match self.round(&run) {
            Ok(()) => self.problem = None,
            Err(Halt::Later(why)) => self.problem = Some(why),
            Err(Halt::Fail(why)) => {
                if self.fail(&run, why).is_err() {
                    self.problem = Some("Could not save the state on this Mac".into());
                }
            }
        }
        let run = self.run()?;
        let now = self.world.now();
        self.shared.note_live(&run.id, |run| {
            run.spent_usd = rules::spent(&run.pods, now);
        });
        Some(match run.phase {
            phase if phase != before => 0,
            Phase::Ready if self.watched => 5,
            Phase::Ready => 15,
            Phase::NoStock => 60,
            Phase::Queued => 30,
            Phase::Storage | Phase::Stopping => 3,
            _ => 8,
        })
    }

    fn stop_for(&self, run: &Run, reason: StopReason) -> Step {
        let now = self.world.now();
        self.edit(&run.id, |run| {
            run.phase = Phase::Stopping;
            run.since = now;
            run.stop_reason = Some(reason);
        })
    }

    /// Runpod's stop time and our own limits fall on the same moment; say which one it was.
    fn why_gone(&self, run: &Run) -> StopReason {
        let soon = self.world.now() + 120;
        let limit = rules::limit_time(&run.pods, run.limit_usd, soon - 120);
        let quiet = run.last_active + i64::from(run.quote.setup.quiet_minutes) * 60;
        if limit.is_some_and(|at| at <= soon) {
            StopReason::Limit
        } else if run.end_by <= soon {
            StopReason::Time
        } else if run.phase == Phase::Ready && quiet <= soon {
            StopReason::Quiet
        } else {
            StopReason::Runpod
        }
    }

    fn round(&mut self, run: &Run) -> Step {
        // The newest use counts before any limit is judged.
        if run.phase == Phase::Ready {
            self.read_metrics(run)?;
        }
        let run = &self.run().ok_or_else(|| save("The run ended".into()))?;
        let now = self.world.now();
        if run.phase != Phase::Stopping {
            let limit = rules::limit_time(&run.pods, run.limit_usd, now);
            let reason = run.stop_wanted.or_else(|| {
                rules::stop_now(
                    run.phase,
                    run.last_active,
                    run.quote.setup.quiet_minutes,
                    run.end_by,
                    limit,
                    now,
                )
                .map(|reason| match (run.off_at, run.off_why) {
                    // Away for longer than that: Runpod turned it off back then, for this reason.
                    (Some(at), Some(why)) if at + SETTLE < now => why,
                    _ => reason,
                })
            });
            if let Some(reason) = reason {
                self.world.close_link();
                return self.stop_for(run, reason);
            }
        }
        match run.phase {
            Phase::Storage => self.storage(run),
            Phase::Downloading => self.downloading(run),
            Phase::WaitingGpu => self.waiting_gpu(run),
            Phase::NoStock => Ok(()),
            Phase::Queued => self.queued(run),
            Phase::Starting => self.starting(run),
            Phase::Loading => self.loading(run),
            Phase::Ready => self.ready(run),
            Phase::Stopping => self.stopping(run),
            Phase::Stopped | Phase::Failed => Ok(()),
        }
    }

    // Storage

    fn storage(&mut self, run: &Run) -> Step {
        let next = if run.quote.needs_download {
            Phase::Downloading
        } else {
            Phase::WaitingGpu
        };
        if run.quote.volume_id.is_some() {
            return self.enter(run, next, None);
        }
        let store = self.shared.get();
        let name = format!("clupiler-{}-{}", store.install, run.id);
        let known = store.volumes.iter().find(|v| v.name == name).cloned();
        let found = match known.as_ref().and_then(|v| v.id.clone()) {
            Some(id) => id,
            None => {
                let asked = known.as_ref().map(|v| v.asked_at);
                let there = match asked {
                    Some(_) => self.find_volume(&name)?,
                    None => None,
                };
                match there {
                    Some(id) => id,
                    // The earlier call may still be making it, and a second one would cost twice.
                    None if asked.is_some_and(|at| self.world.now() - at < SETTLE) => {
                        return Err(save("Waiting for Runpod's answer about the storage".into()))
                    }
                    None => {
                        let gb_month =
                            run.quote.storage_month / f64::from(run.quote.setup.volume_gb.max(1));
                        let now_asks = self.world.prices(&run.quote)?.volume_gb_month;
                        if rules::dearer(gb_month, now_asks) {
                            return Err(went_up(
                                "The storage",
                                gb_month,
                                now_asks,
                                "a GB each month",
                            ));
                        }
                        // Saved first: a crash during the call must not lose storage that costs money.
                        let asked_at = self.world.now();
                        self.shared
                            .change(|store| {
                                store.volumes.retain(|v| v.name != name);
                                store.volumes.push(OwnVolume {
                                    id: None,
                                    name: name.clone(),
                                    size_gb: run.quote.setup.volume_gb,
                                    data_center: run.quote.data_center.clone(),
                                    gb_month,
                                    models: vec![],
                                    account: store.account.clone(),
                                    asked_at,
                                });
                                Ok(())
                            })
                            .map_err(save)?;
                        let made = self.world.create_volume(
                            &name,
                            run.quote.setup.volume_gb,
                            &run.quote.data_center,
                        );
                        match made {
                            Ok(volume) => volume.id,
                            Err(error @ (ApiError::Unclear(_) | ApiError::Offline(_))) => {
                                return Err(error.into())
                            }
                            Err(error) => {
                                self.shared
                                    .change(|store| {
                                        store.volumes.retain(|v| v.name != name);
                                        Ok(())
                                    })
                                    .map_err(save)?;
                                return Err(match error {
                                    ApiError::Busy { .. } => error.into(),
                                    _ => Halt::Fail(format!("Storage: {error}")),
                                });
                            }
                        }
                    }
                }
            }
        };
        self.shared
            .change(|store| {
                if let Some(volume) = store.volumes.iter_mut().find(|v| v.name == name) {
                    volume.id = Some(found.clone());
                }
                if let Some(run) = store.run.as_mut() {
                    run.quote.volume_id = Some(found);
                }
                Ok(())
            })
            .map_err(save)?;
        self.enter(run, next, None)
    }

    /// Our volume by its name. Should Runpod have made it twice, both are kept in the list.
    fn find_volume(&self, name: &str) -> Step<Option<String>> {
        let mut there = self.world.volumes()?.into_iter().filter(|v| v.name == name);
        let first = there.next().map(|v| v.id);
        let more: Vec<String> = there.map(|v| v.id).collect();
        if !more.is_empty() {
            self.shared
                .change(|store| {
                    for id in more {
                        let known = store.volumes.iter().any(|v| v.id.as_ref() == Some(&id));
                        let like = store.volumes.iter().find(|v| v.name == name).cloned();
                        if let (false, Some(like)) = (known, like) {
                            store.volumes.push(OwnVolume {
                                id: Some(id),
                                ..like
                            });
                        }
                    }
                    Ok(())
                })
                .map_err(save)?;
        }
        Ok(first)
    }

    // Pods

    fn lease_for(&self, run: &Run) -> i64 {
        let now = self.world.now();
        let limit = rules::limit_time(&run.pods, run.limit_usd, now);
        rules::lease(
            run.phase,
            run.last_active,
            run.quote.setup.quiet_minutes,
            rules::hard_end(run.end_by, limit),
            now,
        )
    }

    fn plan_pod(&self, run: &Run, kind: PodKind, name: &str) -> Step<NewPod> {
        let setup = &run.quote.setup;
        let volume = run
            .quote
            .volume_id
            .clone()
            .ok_or_else(|| Halt::Fail("The storage is missing".into()))?;
        let base = NewPod {
            name: name.into(),
            image: String::new(),
            args: vec![],
            env: vec![],
            disk_gb: 0,
            ports: vec![],
            volume: Some((volume, pod::VOLUME_PATH.into())),
            data_center: run.quote.data_center.clone(),
            compute: Compute::Cpu {
                id: String::new(),
                vcpus: pod::DOWNLOAD_VCPUS,
            },
            stop_at: Some(self.lease_for(run)),
            run_once: true,
            queue_until: None,
        };
        // The card may be hours old by now: after a download, a wait or a retry.
        let prices = self.world.prices(&run.quote)?;
        Ok(match kind {
            PodKind::Download => {
                let (id, hour) = prices.download.ok_or_else(|| {
                    Halt::Fail("Runpod has no small machine for the download there now".into())
                })?;
                if rules::dearer(run.quote.download_hour, hour) {
                    return Err(went_up(
                        "The download machine",
                        run.quote.download_hour,
                        hour,
                        "an hour",
                    ));
                }
                NewPod {
                    image: pod::DOWNLOAD_IMAGE.into(),
                    args: pod::download_command(),
                    env: pod::download_env(setup),
                    disk_gb: pod::DOWNLOAD_DISK_GB,
                    compute: Compute::Cpu {
                        id,
                        vcpus: pod::DOWNLOAD_VCPUS,
                    },
                    ..base
                }
            }
            PodKind::Gpu => {
                let gpu = &setup.gpus[run.quote.gpu_index];
                let hour = prices
                    .gpu_hour
                    .ok_or_else(|| Halt::Fail("Runpod no longer sells that GPU".into()))?
                    + prices.disk_hour;
                let said = self.rate(run, kind);
                if rules::dearer(said, hour) {
                    return Err(went_up("The GPU", said, hour, "an hour"));
                }
                let guard = (run.phase == Phase::Queued).then(|| {
                    let left =
                        rules::seconds_left(&run.pods, run.limit_usd, said, self.world.now());
                    // It pulls its image before it can count.
                    (left / 60 - 5)
                        .min(i64::from(setup.max_minutes))
                        .clamp(1, QUEUE_GUARD_MINUTES)
                });
                NewPod {
                    image: pod::SERVE_IMAGE.into(),
                    args: pod::serve_command(),
                    env: pod::serve_env(
                        setup,
                        gpu,
                        &self.world.public_key(&run.id).map_err(Halt::Fail)?,
                        &self.world.model_secret().map_err(Halt::Fail)?,
                        guard,
                    ),
                    disk_gb: pod::SERVE_DISK_GB,
                    ports: vec!["22/tcp".into()],
                    compute: Compute::Gpu {
                        id: gpu.id.clone(),
                        count: gpu.count,
                        min_cuda: Some(pod::MIN_CUDA.into()),
                    },
                    ..base
                }
            }
        })
    }

    fn rate(&self, run: &Run, kind: PodKind) -> f64 {
        match kind {
            PodKind::Download => run.quote.download_hour,
            PodKind::Gpu => run.quote.gpu_hour + run.quote.disk_hour,
        }
    }

    /// The pod of this kind that should be on, made if there is none. `Ok(None)`: come back.
    fn ensure_pod(&mut self, run: &Run, kind: PodKind) -> Step<Option<PodView>> {
        let current = run
            .pods
            .iter()
            .rfind(|p| p.kind == kind && p.ended_at.is_none())
            .cloned();
        let now = self.world.now();
        let record = match current {
            Some(record) => record,
            None => {
                self.clear_late(run)?;
                let attempt = run.pods.iter().filter(|p| p.kind == kind).count() as u32 + 1;
                let install = self.shared.get().install;
                let record = PodRecord {
                    name: rules::pod_name(&install, &run.id, kind, attempt),
                    id: None,
                    kind,
                    asked_at: now,
                    tried_at: now,
                    ended_at: None,
                    rate: self.rate(run, kind),
                    stop_at: None,
                };
                // Saved before asking: this is how a crash finds the pod again.
                self.edit(&run.id, |run| run.pods.push(record.clone()))?;
                return self.ask_for_pod(&record);
            }
        };
        match &record.id {
            Some(id) => match self.world.pod(id) {
                Ok(view) => Ok(Some(view)),
                Err(ApiError::NotFound) => {
                    self.mark_gone(run, &record.name)?;
                    Ok(None)
                }
                Err(error) => Err(error.into()),
            },
            None => {
                let there = self
                    .world
                    .pods()?
                    .into_iter()
                    .find(|p| p.name == record.name);
                match there {
                    Some(view) => {
                        self.adopt(run, &record.name, &view)?;
                        self.check_cost(run, record.kind, &view)?;
                        Ok(Some(view))
                    }
                    None if now - record.tried_at.max(record.asked_at) < SETTLE => Ok(None),
                    // Same name and same body, so Runpod gives the first pod again.
                    None => self.ask_for_pod(&record),
                }
            }
        }
    }

    /// Removes a pod from a call that was given up on, should it have come after all.
    fn clear_late(&self, run: &Run) -> Step<bool> {
        let given_up: Vec<&str> = run
            .pods
            .iter()
            .filter(|p| p.id.is_none() && p.ended_at.is_some())
            .map(|p| p.name.as_str())
            .collect();
        if given_up.is_empty() {
            return Ok(false);
        }
        let mut found = false;
        for pod in self.world.pods()? {
            if given_up.contains(&pod.name.as_str()) && pod.status != "TERMINATED" {
                self.world.delete_pod(&pod.id)?;
                found = true;
            }
        }
        Ok(found)
    }

    fn ask_for_pod(&mut self, record: &PodRecord) -> Step<Option<PodView>> {
        // Read again: the new pod's own rate counts for its first stop time.
        let run = &self.run().ok_or_else(|| save("The run ended".into()))?;
        let mut plan = match self.plan_pod(run, record.kind, &record.name) {
            Ok(plan) => plan,
            // Nothing was asked yet, so there is nothing to look for.
            Err(halt) if record.stop_at.is_none() => {
                self.drop_record(run, &record.name)?;
                return Err(halt);
            }
            Err(halt) => return Err(halt),
        };
        // A repeat must be the same request word for word, or Runpod takes it for another one.
        let first = record.stop_at.filter(|at| *at > self.world.now() + 120);
        plan.stop_at = first.or(plan.stop_at);
        let now = self.world.now();
        self.edit(&run.id, |run| {
            if let Some(record) = run.pods.iter_mut().find(|p| p.name == record.name) {
                record.stop_at = plan.stop_at;
                record.tried_at = now;
            }
        })?;
        match self.world.create_pod(&plan) {
            Ok(Created::Pod(view)) => {
                self.adopt(run, &record.name, &view)?;
                self.check_cost(run, record.kind, &view)?;
                Ok(Some(view))
            }
            // Only a queue request can be queued.
            Ok(Created::Queued(_)) => Err(Halt::Fail("Runpod gave an unexpected answer".into())),
            Err(error @ (ApiError::Unclear(_) | ApiError::Offline(_))) => Err(error.into()),
            // Runpod holds an earlier call with this name. Kept as ended, so a pod that still
            // turns up is removed, and the next try has a new name.
            Err(ApiError::Conflict(_)) => {
                self.mark_ended(run, &record.name)?;
                Ok(None)
            }
            Err(error) => {
                if record.stop_at.is_none() {
                    // A clear no to the first call: nothing was made.
                    self.drop_record(run, &record.name)?;
                } else {
                    // An earlier call got no answer, so its pod may still turn up.
                    self.mark_ended(run, &record.name)?;
                }
                match error {
                    ApiError::NoCapacity(_) if record.kind == PodKind::Gpu => {
                        self.enter(run, Phase::NoStock, None)?;
                        Ok(None)
                    }
                    ApiError::Busy { .. } => Err(error.into()),
                    _ => Err(Halt::Fail(error.to_string())),
                }
            }
        }
    }

    fn adopt(&self, run: &Run, name: &str, view: &PodView) -> Step {
        let disk = match run.pods.iter().find(|p| p.name == name).map(|p| p.kind) {
            Some(PodKind::Download) => 0.0,
            _ => run.quote.disk_hour,
        };
        self.edit(&run.id, |run| {
            if let Some(record) = run.pods.iter_mut().find(|p| p.name == name) {
                record.id = Some(view.id.clone());
                record.stop_at = view.stop_at;
                // Never plan with less than what Runpod says it charges.
                record.rate = record.rate.max(view.cost_hour + disk);
            }
        })
    }

    /// The pod is ours to pay for, so a surprise in its price ends the run.
    fn check_cost(&self, run: &Run, kind: PodKind, view: &PodView) -> Step {
        let said = self.rate(run, kind);
        if view.cost_hour > said * 1.02 + 0.01 {
            return Err(Halt::Fail(format!(
                "Runpod charges ${:.2} an hour for this pod, and the card said ${said:.2}. It was turned off.",
                view.cost_hour
            )));
        }
        Ok(())
    }

    fn drop_record(&self, run: &Run, name: &str) -> Step {
        self.edit(&run.id, |run| run.pods.retain(|p| p.name != name))
    }

    fn mark_ended(&self, run: &Run, name: &str) -> Step {
        self.mark_ended_at(run, name, self.world.now())
    }

    /// Gone without us: Runpod stopped it at its stop time, however late we look.
    fn mark_gone(&self, run: &Run, name: &str) -> Step {
        let now = self.world.now();
        let stop_at = run.pods.iter().find(|p| p.name == name);
        let stop_at = stop_at.and_then(|p| p.stop_at);
        self.mark_ended_at(run, name, stop_at.map_or(now, |at| now.min(at + SETTLE)))
    }

    fn mark_ended_at(&self, run: &Run, name: &str, now: i64) -> Step {
        self.edit(&run.id, |run| {
            if let Some(record) = run.pods.iter_mut().find(|p| p.name == name) {
                record.ended_at.get_or_insert(now);
            }
        })
    }

    /// Removes a pod and says whether Runpod confirmed it.
    fn end_pod(&self, run: &Run, name: &str, id: &str) -> Step<bool> {
        match self.world.pod(id) {
            Err(ApiError::NotFound) => {
                self.mark_gone(run, name)?;
                return Ok(true);
            }
            Ok(view) if gone(&view.status) => self.mark_gone(run, name)?,
            _ => {}
        }
        self.world.delete_pod(id)?;
        let ended = match self.world.pod(id) {
            Err(ApiError::NotFound) => true,
            Ok(view) => view.status == "TERMINATED",
            Err(error) => return Err(error.into()),
        };
        if ended {
            self.mark_ended(run, name)?;
        }
        Ok(ended)
    }

    /// Moves Runpod's own stop time. Runpod's answer is the truth, not our record of it.
    fn keep_lease(&self, run: &Run, view: &PodView) -> Step {
        // A price that changes while it runs counts for the limit.
        let dearer = run
            .pods
            .iter()
            .any(|p| p.id.as_deref() == Some(view.id.as_str()) && view.cost_hour > p.rate + 0.005);
        if dearer {
            self.adopt(run, &view.name, view)?;
        }
        let run = self.run().unwrap_or_else(|| run.clone());
        let wanted = self.lease_for(&run);
        let limit = rules::limit_time(&run.pods, run.limit_usd, self.world.now());
        let mut stop_at = view.stop_at;
        if rules::should_move(view.stop_at, wanted) {
            match self.world.set_stop_at(&view.id, wanted) {
                Ok(()) => stop_at = Some(wanted),
                // Stopped or busy just now: the next reading tells.
                Err(ApiError::Conflict(_)) => {}
                Err(error) => return Err(Halt::Later(error.to_string())),
            }
        }
        let why = stop_at
            .filter(|_| run.phase == Phase::Ready)
            .map(|at| rules::off_why(at, run.end_by, limit));
        self.edit(&run.id, |run| {
            run.off_at = stop_at;
            run.off_why = why;
            if let Some(record) = run
                .pods
                .iter_mut()
                .find(|p| p.id.as_deref() == Some(view.id.as_str()))
            {
                record.stop_at = stop_at;
            }
        })
    }

    fn ask(&self, id: &str, command: &[&str]) -> Step<Option<String>> {
        match self.world.exec(id, command) {
            Ok(out) if out.code == Some(0) && !out.timed_out => Ok(Some(out.stdout)),
            Ok(_) => Ok(None),
            // The container is still being made.
            Err(ApiError::Conflict(_) | ApiError::NotFound | ApiError::Rejected { .. }) => Ok(None),
            // Without an answer the time limits must still be looked at, so this is "nothing yet".
            Err(ApiError::Unclear(_) | ApiError::Offline(_) | ApiError::Busy { .. }) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    fn ask_status(&self, id: &str) -> Step<serde_json::Value> {
        Ok(self
            .ask(id, pod::ASK_STATUS)?
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(serde_json::Value::Null))
    }

    fn fail_with_log(&mut self, run: &Run, id: &str, reason: &str) -> Step {
        let log = self.ask(id, pod::ASK_LOG).ok().flatten();
        let gpu = &run.quote.setup.gpus[run.quote.gpu_index];
        let no_room = log.as_deref().is_some_and(|log| {
            let log = log.to_lowercase();
            log.contains("out of memory") || log.contains("no available memory for the cache")
        });
        let reason = if no_room {
            format!(
                "The model did not fit on {}x {}.",
                gpu.count, run.quote.gpu_name
            )
        } else {
            reason.to_string()
        };
        self.edit(&run.id, |run| run.log = log)?;
        Err(Halt::Fail(reason))
    }

    // Download

    fn downloading(&mut self, run: &Run) -> Step {
        let used = run
            .pods
            .iter()
            .filter(|p| p.kind == PodKind::Download)
            .count();
        let live = run
            .pods
            .iter()
            .any(|p| p.kind == PodKind::Download && p.ended_at.is_none());
        if !live && used >= MAX_DOWNLOAD_PODS {
            return Err(Halt::Fail("The download stopped three times".into()));
        }
        let Some(view) = self.ensure_pod(run, PodKind::Download)? else {
            return Ok(());
        };
        let name = view.name.clone();
        if gone(&view.status) {
            self.end_pod(run, &name, &view.id)?;
            return Ok(());
        }
        let now = self.world.now();
        self.shared.note_live(&run.id, |run| run.last_active = now);
        self.keep_lease(run, &view)?;
        let status = self.ask_status(&view.id)?;
        let done = status["done"].as_u64().unwrap_or(0);
        match status["state"].as_str() {
            Some("done") => {
                let key = pod::model_key(&run.quote.setup);
                let volume = run.quote.volume_id.clone();
                self.shared
                    .change(|store| {
                        store.self_stop_proven |= status["selfStop"] == true;
                        if let Some(own) = store.volumes.iter_mut().find(|v| v.id == volume) {
                            if !own.models.contains(&key) {
                                own.models.push(key);
                            }
                        }
                        Ok(())
                    })
                    .map_err(save)?;
                if self.end_pod(run, &name, &view.id)? {
                    self.download = None;
                    return self.enter(run, Phase::WaitingGpu, None);
                }
                return Ok(());
            }
            Some("failed") => {
                let why = status["reason"].as_str().unwrap_or("no reason given");
                let why = format!("The download failed: {why}");
                return self.fail_with_log(run, &view.id, &why);
            }
            _ => {}
        }
        let (best, since) = self.download.unwrap_or((0, run.since));
        if done > best {
            self.download = Some((done, now));
        } else if now - since > STALL_TIMEOUT {
            return self.fail_with_log(
                run,
                &view.id,
                "The download made no progress for 15 minutes",
            );
        } else {
            self.download = Some((best, since));
        }
        let total = status["total"].as_u64().unwrap_or(0);
        self.shared.note_live(&run.id, |run| {
            run.progress = (total > 0).then(|| (done as f64 / total as f64).clamp(0.0, 1.0));
        });
        Ok(())
    }

    // GPU

    fn waiting_gpu(&mut self, run: &Run) -> Step {
        let asked = run
            .pods
            .iter()
            .any(|p| p.kind == PodKind::Gpu && p.ended_at.is_none());
        if !asked && self.too_little_left(run) {
            return self.stop_for(run, StopReason::Limit);
        }
        if self.ensure_pod(run, PodKind::Gpu)?.is_some() {
            self.enter(run, Phase::Starting, None)?;
        }
        Ok(())
    }

    fn too_little_left(&self, run: &Run) -> bool {
        let rate = self.rate(run, PodKind::Gpu);
        rules::seconds_left(&run.pods, run.limit_usd, rate, self.world.now()) < MIN_LEFT
    }

    fn queued(&mut self, run: &Run) -> Step {
        let name = run
            .queued_name
            .clone()
            .ok_or_else(|| Halt::Fail("The place in the queue is missing".into()))?;
        // First the pod itself: a place that was asked for twice gives it under either id.
        let pods = self.world.pods()?;
        if let Some(pod) = pods.iter().find(|p| p.name == name && !gone(&p.status)) {
            return self.take_queued(run, &name, pod);
        }
        let view = match &run.queued_id {
            Some(id) => self.world.queued(id)?,
            None => match self.world.find_queued(&name)?.into_iter().next() {
                Some(view) => {
                    self.edit(&run.id, |run| run.queued_id = Some(view.id.clone()))?;
                    view
                }
                None => {
                    let now = self.world.now();
                    // The queue takes no idempotency key: an unanswered call may still get its place.
                    if run.queue_asked.is_some_and(|at| now - at < SETTLE) {
                        return Ok(());
                    }
                    if self.too_little_left(run) {
                        return self.stop_for(run, StopReason::Limit);
                    }
                    let mut plan = self.plan_pod(run, PodKind::Gpu, &name)?;
                    plan.stop_at = None;
                    plan.run_once = false;
                    plan.queue_until = Some(run.end_by);
                    self.edit(&run.id, |run| run.queue_asked = Some(now))?;
                    return match self.world.create_pod(&plan) {
                        Ok(Created::Queued(id)) => {
                            self.edit(&run.id, |run| run.queued_id = Some(id))
                        }
                        Ok(Created::Pod(pod)) => self.take_queued(run, &name, &pod),
                        Err(error @ (ApiError::Unclear(_) | ApiError::Offline(_)))
                        | Err(error @ ApiError::Busy { .. }) => Err(error.into()),
                        Err(error) => {
                            self.leave_queue(run, format!("Runpod's queue said no: {error}"))
                        }
                    };
                }
            },
        };
        match (view.status.as_str(), &view.pod_id) {
            ("DEPLOYED", Some(id)) => match self.world.pod(id) {
                Ok(pod) => self.take_queued(run, &name, &pod),
                Err(ApiError::NotFound) => {
                    self.leave_queue(run, "The GPU came and was gone again".into())
                }
                Err(error) => Err(error.into()),
            },
            ("FAILED", _) => {
                let why = view.failure.unwrap_or_else(|| "no reason given".into());
                self.leave_queue(run, format!("Runpod's queue gave up: {why}"))
            }
            ("EXPIRED" | "CANCELLED", _) => {
                self.leave_queue(run, "The wait in the queue ended".into())
            }
            _ => Ok(()),
        }
    }

    fn leave_queue(&mut self, run: &Run, note: String) -> Step {
        let now = self.world.now();
        self.edit(&run.id, |run| {
            run.queued_id = None;
            run.queued_name = None;
            run.queue_asked = None;
            run.end_by = now + i64::from(run.quote.setup.max_minutes) * 60;
        })?;
        self.enter(run, Phase::NoStock, Some(note))
    }

    /// A pod from the queue has no stop time: it gets one before anything else happens.
    fn take_queued(&mut self, run: &Run, name: &str, pod: &PodView) -> Step {
        let now = self.world.now();
        let rate = self
            .rate(run, PodKind::Gpu)
            .max(pod.cost_hour + run.quote.disk_hour);
        self.edit(&run.id, |run| {
            if !run.pods.iter().any(|p| p.name == name) {
                run.pods.push(PodRecord {
                    name: name.into(),
                    id: Some(pod.id.clone()),
                    kind: PodKind::Gpu,
                    asked_at: pod.started_at.unwrap_or(now).min(now),
                    tried_at: now,
                    ended_at: None,
                    rate,
                    stop_at: pod.stop_at,
                });
            }
            run.end_by = now + i64::from(run.quote.setup.max_minutes) * 60;
        })?;
        self.keep_lease(run, pod)?;
        // A call that was sent twice may hold a second place.
        self.leave_places(name)?;
        self.edit(&run.id, |run| {
            run.queued_id = None;
            run.queued_name = None;
            run.queue_asked = None;
        })?;
        self.enter(run, Phase::Starting, None)?;
        self.check_cost(run, PodKind::Gpu, pod)
    }

    /// Gives up every place in the queue with this name. Says whether there was one.
    fn leave_places(&self, name: &str) -> Step<bool> {
        let mut found = false;
        for place in self.world.find_queued(name)? {
            if place.status == "QUEUED" {
                self.world.cancel_queued(&place.id)?;
                found = true;
            }
        }
        Ok(found)
    }

    /// The GPU pod now, or an error when it is no longer on.
    fn gpu_pod(&mut self, run: &Run, max_age: i64) -> Step<PodView> {
        let now = self.world.now();
        if let Some((view, at)) = &self.view {
            let same = run
                .pods
                .iter()
                .any(|p| p.ended_at.is_none() && p.id.as_deref() == Some(view.id.as_str()));
            if same && now - at < max_age {
                return Ok(view.clone());
            }
        }
        let record = run
            .pods
            .iter()
            .rfind(|p| p.kind == PodKind::Gpu && p.ended_at.is_none())
            .ok_or_else(|| Halt::Fail("The GPU pod is gone".into()))?;
        let id = record
            .id
            .clone()
            .ok_or_else(|| save("Waiting for Runpod's answer".into()))?;
        match self.world.pod(&id) {
            Ok(view) => {
                self.view = Some((view.clone(), now));
                Ok(view)
            }
            Err(ApiError::NotFound) => {
                self.mark_gone(run, &record.name)?;
                Ok(PodView {
                    id,
                    name: record.name.clone(),
                    status: "TERMINATED".into(),
                    cost_hour: 0.0,
                    started_at: None,
                    stop_at: None,
                    ssh: None,
                    gpu_use: vec![],
                    gpu_memory: vec![],
                    restarts: 0,
                    last_exit: None,
                })
            }
            Err(error) => Err(error.into()),
        }
    }

    fn connect(&mut self, run: &Run, view: &PodView) -> Step<bool> {
        if self.world.link_alive() {
            return Ok(true);
        }
        let Some(ssh) = &view.ssh else {
            return Ok(false);
        };
        let Some(host_key) = self
            .ask(&view.id, pod::ASK_HOST_KEY)?
            .and_then(|answer| pod::clean_host_key(&answer))
        else {
            return Ok(false);
        };
        self.world
            .open_link(&run.id, ssh, &host_key)
            .map(|()| true)
            .map_err(Halt::Later)
    }

    fn starting(&mut self, run: &Run) -> Step {
        let view = self.gpu_pod(run, 0)?;
        if gone(&view.status) && self.why_gone(run) != StopReason::Runpod {
            return self.stop_for(run, self.why_gone(run));
        }
        if gone(&view.status) || view.restarts >= 3 {
            return Err(Halt::Fail(
                "The pod stopped before the model started".into(),
            ));
        }
        let now = self.world.now();
        self.shared.note_live(&run.id, |run| run.last_active = now);
        self.keep_lease(run, &view)?;
        if now - run.since > START_TIMEOUT {
            return self.fail_with_log(run, &view.id, "The pod did not start within 25 minutes");
        }
        if view.status != "RUNNING" {
            return Ok(());
        }
        if self.ask_status(&view.id)?["state"] == "failed" {
            return self.fail_with_log(run, &view.id, "The model program could not start");
        }
        if self.connect(run, &view)? {
            self.enter(run, Phase::Loading, None)?;
        }
        Ok(())
    }

    fn loading(&mut self, run: &Run) -> Step {
        let view = self.gpu_pod(run, 0)?;
        if gone(&view.status) && self.why_gone(run) != StopReason::Runpod {
            return self.stop_for(run, self.why_gone(run));
        }
        if gone(&view.status) || view.restarts >= 3 {
            return Err(Halt::Fail("The pod stopped while loading the model".into()));
        }
        let now = self.world.now();
        // Loading is not idle.
        self.shared.note_live(&run.id, |run| run.last_active = now);
        self.keep_lease(run, &view)?;
        let status = self.ask_status(&view.id)?;
        if status["state"] == "failed" {
            let why = status["reason"]
                .as_str()
                .unwrap_or("The model did not load");
            return self.fail_with_log(run, &view.id, why);
        }
        if now - run.since > LOAD_TIMEOUT {
            return self.fail_with_log(run, &view.id, "The model did not load within 45 minutes");
        }
        if self.connect(run, &view)? && self.world.healthy() {
            self.metrics = None;
            self.enter(run, Phase::Ready, None)?;
            self.edit(&run.id, |run| run.ready_at = Some(now))?;
        }
        Ok(())
    }

    fn read_metrics(&mut self, run: &Run) -> Step {
        let now = self.world.now();
        let linked = self.world.link_alive();
        let text = linked.then(|| self.world.metrics()).flatten();
        let Some(after) = text.as_deref().map(rules::parse_metrics) else {
            self.shared.note_live(&run.id, |run| {
                run.live.linked = false;
                run.live.tokens_per_second = 0.0;
            });
            return Ok(());
        };
        let before = self.metrics.as_ref();
        let used = rules::is_use(before.map(|(m, _)| m), &after);
        let speed = before.map_or(0.0, |(m, at)| rules::speed(m, &after, (now - at) as f64));
        self.shared.note_live(&run.id, |run| {
            run.live.at = now;
            run.live.linked = true;
            run.live.running = after.running.max(0.0) as u32;
            run.live.waiting = after.waiting.max(0.0) as u32;
            run.live.tokens_per_second = speed;
            run.live.cache_use = after.cache;
            if used {
                run.last_active = now;
            }
        });
        self.metrics = Some((after, now));
        Ok(())
    }

    fn ready(&mut self, run: &Run) -> Step {
        let view = self.gpu_pod(run, 14)?;
        if gone(&view.status) || view.restarts >= 3 {
            self.world.close_link();
            return self.stop_for(run, self.why_gone(run));
        }
        self.shared.note_live(&run.id, |run| {
            run.live.gpu_use = view.gpu_use.clone();
            run.live.gpu_memory = view.gpu_memory.clone();
        });
        self.keep_lease(run, &view)?;
        let off_at = self.run().and_then(|run| run.off_at);
        if let Some((cached, _)) = self.view.as_mut() {
            cached.stop_at = off_at;
        }
        if !self.world.link_alive() {
            if self.ask_status(&view.id)?["state"] == "failed" {
                return self.fail_with_log(run, &view.id, "The model program stopped");
            }
            self.connect(run, &view)?;
        } else if !self.world.healthy() && self.ask_status(&view.id)?["state"] == "failed" {
            return self.fail_with_log(run, &view.id, "The model program stopped");
        }
        Ok(())
    }

    // The end

    fn fail(&mut self, run: &Run, why: String) -> Result<(), ()> {
        self.world.close_link();
        let now = self.world.now();
        self.edit(&run.id, |run| {
            run.phase = Phase::Stopping;
            run.since = now;
            run.stop_reason = Some(StopReason::Failed);
            run.note = Some(why);
        })
        .map_err(|_| ())
    }

    fn stopping(&mut self, run: &Run) -> Step {
        self.world.close_link();
        let now = self.world.now();
        if let Some(name) = &run.queued_name {
            if let Some(id) = &run.queued_id {
                self.world.cancel_queued(id)?;
            }
            if self.leave_places(name)? {
                return Err(save("Leaving Runpod's queue".into()));
            }
            // It may have come just before the cancel: in the list, or only known to the queue yet.
            let listed = self.world.pods()?.into_iter().find(|p| &p.name == name);
            let mut came = listed.filter(|p| p.status != "TERMINATED").map(|p| p.id);
            if let (None, Some(id)) = (&came, &run.queued_id) {
                let place = match self.world.queued(id) {
                    Ok(view) => view.pod_id,
                    Err(ApiError::NotFound) => None,
                    Err(error) => return Err(error.into()),
                };
                if let Some(pod) = place {
                    came = match self.world.pod(&pod) {
                        Ok(view) if view.status != "TERMINATED" => Some(pod),
                        Ok(_) | Err(ApiError::NotFound) => None,
                        Err(error) => return Err(error.into()),
                    };
                }
            }
            if let Some(pod) = came {
                self.world.delete_pod(&pod)?;
                return Err(save(
                    "Removing the pod that just came from the queue".into(),
                ));
            }
            let asked = run.queue_asked.unwrap_or(run.since);
            if run.queued_id.is_none() && now - asked < SETTLE {
                return Err(save("Making sure nothing is left in the queue".into()));
            }
            self.edit(&run.id, |run| {
                run.queued_name = None;
                run.queued_id = None;
            })?;
        }
        let mut open = self.clear_late(run)?;
        for record in run.pods.iter().filter(|p| p.ended_at.is_none()) {
            match &record.id {
                Some(id) => match self.end_pod(run, &record.name, id) {
                    Ok(ended) => open |= !ended,
                    Err(Halt::Later(why)) | Err(Halt::Fail(why)) => {
                        // Never "off" without Runpod's word. Its own stop time still holds.
                        return Err(save(why));
                    }
                },
                None => {
                    let there = self
                        .world
                        .pods()?
                        .into_iter()
                        .find(|p| p.name == record.name);
                    match there {
                        Some(view) => {
                            self.adopt(run, &record.name, &view)?;
                            open = true;
                        }
                        None if now - record.tried_at.max(record.asked_at) < SETTLE => {
                            open = true;
                        }
                        // Kept by name, so a pod that still turns up is known as ours and removed.
                        None => self.mark_ended(run, &record.name)?,
                    }
                }
            }
        }
        if open {
            return Ok(());
        }
        self.settle_volume(run)?;
        // Before the run counts as over: the next Start puts its own key in the same place.
        self.world.forget_run(&run.id);
        self.edit(&run.id, |run| {
            run.spent_usd = rules::spent(&run.pods, now);
            run.phase = if run.stop_reason == Some(StopReason::Failed) {
                Phase::Failed
            } else {
                Phase::Stopped
            };
            run.since = now;
            run.ended_at = Some(now);
            run.stop_wanted = None;
            run.off_at = None;
            run.off_why = None;
            run.live = Live::default();
            run.progress = None;
        })?;
        self.metrics = None;
        self.view = None;
        self.download = None;
        Ok(())
    }

    /// Storage that was asked for without an answer costs money too: find it, or know it is not there.
    fn settle_volume(&self, run: &Run) -> Step {
        let store = self.shared.get();
        let name = format!("clupiler-{}-{}", store.install, run.id);
        let Some(open) = store
            .volumes
            .iter()
            .find(|v| v.name == name && v.id.is_none())
        else {
            return Ok(());
        };
        let found = self.find_volume(&name)?;
        if found.is_none() && self.world.now() - open.asked_at < SETTLE {
            return Err(save("Making sure no storage was left behind".into()));
        }
        self.shared
            .change(|store| {
                match found {
                    Some(id) => {
                        for volume in store.volumes.iter_mut().filter(|v| v.name == name) {
                            volume.id.get_or_insert(id.clone());
                        }
                    }
                    None => store.volumes.retain(|v| v.name != name),
                }
                Ok(())
            })
            .map_err(save)
    }

    /// Pods on the account that are not ours. A pod of ours from a finished run is removed.
    pub fn unknown(&self) -> Result<Vec<UnknownPod>, ApiError> {
        let pods = self.world.pods()?;
        let store = self.shared.get();
        let runs: Vec<Run> = store.run.iter().chain(&store.past).cloned().collect();
        let mut unknown = Vec::new();
        for pod in pods.into_iter().filter(|p| p.status != "TERMINATED") {
            let waiting = runs
                .iter()
                .any(|run| run.queued_name.as_deref() == Some(pod.name.as_str()));
            if waiting {
                continue;
            }
            if !rules::is_ours(&pod.id, &pod.name, &runs) {
                unknown.push(UnknownPod {
                    id: pod.id,
                    name: pod.name,
                    status: pod.status,
                    cost_hour: pod.cost_hour,
                });
                continue;
            }
            let over = runs.iter().any(|run| {
                run.pods.iter().any(|p| {
                    (run.phase.over() || p.ended_at.is_some())
                        && match &p.id {
                            Some(id) => *id == pod.id,
                            None => p.name == pod.name,
                        }
                })
            });
            if over {
                let _ = self.world.delete_pod(&pod.id);
            }
        }
        Ok(unknown)
    }
}

#[cfg(test)]
#[path = "engine_tests.rs"]
mod tests;
