//! The supervisor: the only code that creates, keeps or removes a pod.
//! Each `step` does one round for the current run and says when to come back.
//! The window can only leave wishes in the store; this code checks every limit itself.
use super::api::{ApiError, Compute, Created, ExecOut, NewPod, PodView, QueuedView, VolumeView};
use super::pod;
use super::rules::{self, Metrics, Prices};
use super::store::{self, Loose, OwnVolume, Store};
use super::types::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const START_TIMEOUT: i64 = 25 * 60;
const LOAD_TIMEOUT: i64 = 45 * 60;
const LINK_GRACE: i64 = 2 * 60;
const STALL_TIMEOUT: i64 = 15 * 60;
/// How long a create call without an answer may still turn into a pod.
const SETTLE: i64 = 90;
/// Runpod takes no repeat key for storage or the queue, so those are asked for only once.
pub const UNANSWERED: i64 = 10 * 60;
const DAY: i64 = 24 * 3600;
const MAX_DOWNLOAD_PODS: usize = 3;
/// A GPU is not worth renting for less than this before the limit.
pub const MIN_LEFT: i64 = 10 * 60;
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
    /// The supervisor must never wait for an optional progress reading.
    fn read_log(&self, id: &str, report: impl FnOnce(ExecOut) + Send + 'static);
    fn find_queued(&self, name: &str) -> Result<Vec<QueuedView>, ApiError>;
    fn queued(&self, id: &str) -> Result<QueuedView, ApiError>;
    fn cancel_queued(&self, id: &str) -> Result<(), ApiError>;
    fn volumes(&self) -> Result<Vec<VolumeView>, ApiError>;
    fn create_volume(&self, name: &str, gb: u32, place: &str) -> Result<VolumeView, ApiError>;
    fn prices(&self, quote: &Quote) -> Result<Prices, ApiError>;
    fn public_key(&self, run: &str) -> Result<String, String>;
    fn model_secret(&self, run: &Run) -> Result<String, String>;
    fn open_link(
        &mut self,
        run: &Run,
        ssh: &(String, u16, String),
        host_key: &str,
    ) -> Result<(), String>;
    fn link_alive(&mut self) -> bool;
    fn close_link(&mut self);
    fn healthy(&self, run: &Run) -> bool;
    fn metrics(&self, run: &Run) -> Option<Metrics>;
    fn forget_run(&self, run: &Run);
}

/// The store in memory and on disk. A change that can't be saved is not made, except on the way off.
#[derive(Clone)]
pub struct Shared {
    pub path: PathBuf,
    inner: Arc<Mutex<Store>>,
}

impl Shared {
    pub fn open(path: PathBuf) -> Result<Self, String> {
        let mut store = store::read(&path)?;
        store.prune(super::unix_now());
        Ok(Self {
            path,
            inner: Arc::new(Mutex::new(store)),
        })
    }

    pub fn get(&self) -> Store {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn same_account(&self, account: &str) -> bool {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).account == account
    }

    pub fn change<T>(
        &self,
        edit: impl FnOnce(&mut Store) -> Result<T, String>,
    ) -> Result<T, String> {
        self.save(edit, false)
    }

    /// As `change`, but it also counts when the disk is full. The next save then writes it.
    pub fn hold<T>(&self, edit: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
        self.save(edit, true)
    }

    fn save<T>(
        &self,
        edit: impl FnOnce(&mut Store) -> Result<T, String>,
        hold: bool,
    ) -> Result<T, String> {
        let mut store = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = store.clone();
        let value = edit(&mut next)?;
        next.prune(super::unix_now());
        if next != *store {
            if let Err(error) = store::write(&self.path, &next) {
                if !hold {
                    return Err(error);
                }
            }
            *store = next;
        }
        Ok(value)
    }

    /// For readings that change every few seconds and may be lost in a crash.
    fn note_live(&self, run_id: &str, edit: impl FnOnce(&mut Run)) {
        let mut store = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(run) = store.live_mut(run_id) {
            edit(run);
        }
    }
}

pub struct Engine<W: World> {
    /// Fixed for the life of a worker. None is the account cleanup worker.
    run_id: Option<String>,
    pub world: W,
    pub shared: Shared,
    pub problem: Option<String>,
    /// Readings come faster while someone looks at the page.
    pub watched: bool,
    metrics: Option<(Metrics, i64)>,
    /// The pod downloading the model, the most it had, and since when.
    download: Option<(String, u64, i64)>,
    /// Last attempt, even if the log was unavailable.
    log_asked: Option<(String, i64)>,
    /// When the load time was first seen to be over with no way to ask the model.
    overdue: Option<i64>,
    view: Option<(PodView, i64)>,
    /// When loose ends were last looked for.
    tidied: i64,
    /// The pod whose price was last confirmed, and when.
    priced: Option<(String, i64)>,
    /// Pods and places from the queue that can't be read, and since when.
    unseen: RefCell<HashMap<String, i64>>,
    /// Runpod refused the key in the last round, or while cleaning up.
    refused: bool,
    tidy_refused: bool,
}

/// Why a round ended early.
enum Halt {
    /// Try again next round; nothing is lost.
    Later(String),
    /// As `Later`, and it takes another key.
    Refused(String),
    /// Runpod asked us to wait this many seconds.
    Busy(String, u64),
    /// This run can't go on.
    Fail(String),
}

impl From<ApiError> for Halt {
    fn from(error: ApiError) -> Self {
        match error {
            ApiError::Rejected { .. } => Halt::Fail(error.to_string()),
            ApiError::Busy { retry_after } => Halt::Busy(error.to_string(), retry_after),
            ApiError::Unauthorized(_) => Halt::Refused(error.to_string()),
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

fn volume_name(install: &str, run: &str) -> String {
    format!("clupiler-{install}-{run}")
}

/// The time the user allowed, less what Runpod may need to act on it.
fn end_of(run: &Run) -> i64 {
    run.end_by - rules::STOP_DELAY
}

/// When the pod says loading began, so time the app was away still counts towards its longest load.
fn load_began(status: &serde_json::Value, earliest: i64, now: i64) -> Option<i64> {
    Some(status["at"].as_i64()?.max(earliest).min(now))
}

fn gone(status: &str) -> bool {
    matches!(status, "EXITED" | "ERROR" | "TERMINATED")
}

impl<W: World> Engine<W> {
    pub fn new(world: W, shared: Shared, run_id: Option<String>) -> Self {
        Self {
            run_id,
            world,
            shared,
            problem: None,
            watched: false,
            metrics: None,
            download: None,
            log_asked: None,
            overdue: None,
            view: None,
            tidied: 0,
            priced: None,
            unseen: RefCell::default(),
            refused: false,
            tidy_refused: false,
        }
    }

    /// The key may still read, but it can't do what turning things off needs.
    pub fn refused(&self) -> bool {
        self.refused || self.tidy_refused
    }

    /// Whether a 404 may only mean that Runpod's reading is behind.
    fn just_asked(&self, record: &PodRecord) -> bool {
        self.world.now() - record.tried_at.max(record.asked_at) < SETTLE
    }

    /// As `just_asked`, for what the queue made: counted from the first time it was missing.
    fn just_missing(&self, id: &str) -> bool {
        let now = self.world.now();
        let mut unseen = self.unseen.borrow_mut();
        now - *unseen.entry(id.into()).or_insert(now) < SETTLE
    }

    /// A pod whose end was already written down.
    fn known_gone(&self, id: &str) -> bool {
        let store = self.shared.get();
        let mut pods = store.runs.iter().chain(&store.past).flat_map(|r| &r.pods);
        pods.any(|p| p.id.as_deref() == Some(id) && p.ended_at.is_some())
    }

    fn run(&self) -> Option<Run> {
        let id = self.run_id.as_deref()?;
        let store = self.shared.inner.lock().unwrap_or_else(|e| e.into_inner());
        store.live(id).cloned()
    }

    /// Holds on a full disk too: what is known about a paid pod must count for the limits.
    fn edit(&self, run_id: &str, edit: impl FnOnce(&mut Run)) -> Step {
        let change = |store: &mut Store| {
            let run = store.live_mut(run_id);
            edit(run.ok_or("The run is no longer there")?);
            Ok(())
        };
        self.shared.hold(change).map_err(save)
    }

    /// Before a paid call: it must be on the disk, and a stop that was just clicked wins.
    fn before_paying(&self, run_id: &str, edit: impl FnOnce(&mut Store)) -> Step {
        let change = |store: &mut Store| {
            let run = store.live(run_id);
            if run
                .ok_or("The run is no longer there")?
                .stop_wanted
                .is_some()
            {
                return Err("It is being turned off".into());
            }
            edit(store);
            Ok(())
        };
        self.shared.change(change).map_err(save)
    }

    fn enter(&mut self, run: &Run, phase: Phase, note: Option<String>) -> Step {
        let now = self.world.now();
        self.edit(&run.id, |run| {
            run.progress = None;
            run.set_phase(phase, now);
            run.last_active = now;
            run.note = note;
        })
    }

    /// One round. Returns the seconds until the next one, or None when there is nothing to watch.
    pub fn step(&mut self) -> Option<u64> {
        if self.run_id.is_none() {
            self.tidy();
            return self.unsettled().then_some(60);
        }
        self.refused = false;
        let Some(run) = self.run() else {
            self.world.close_link();
            self.metrics = None;
            self.view = None;
            self.problem = None;
            return None;
        };
        let before = run.phase;
        let mut pause = 0;
        match self.round(&run) {
            Ok(()) => self.problem = None,
            Err(Halt::Later(why)) => self.problem = Some(why),
            Err(Halt::Refused(why)) => {
                self.problem = Some(why);
                self.refused = true;
            }
            Err(Halt::Busy(why, seconds)) => {
                self.problem = Some(why);
                pause = seconds.min(60);
            }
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
        let next = match run.phase {
            phase if phase != before => 0,
            Phase::Ready if self.watched => 5,
            Phase::Ready => 15,
            Phase::NoStock => 60,
            Phase::Queued => 30,
            Phase::Storage | Phase::Stopping => 3,
            _ => 8,
        };
        let delay = next.max(pause);
        if run.phase == Phase::Stopping {
            return Some(delay);
        }
        // Don't sleep through a deadline, even when Runpod asks us to back off.
        let end = match run.phase {
            Phase::NoStock | Phase::Queued => end_of(&run),
            _ => rules::hard_end(
                end_of(&run),
                rules::limit_time(&run.pods, run.limit_usd, now),
            ),
        };
        Some(delay.min(end.saturating_sub(now).max(0) as u64))
    }

    /// Paid things from calls that never got an answer, apart from the current run's own storage.
    fn open_ends(&self) -> (Vec<Loose>, Vec<OwnVolume>) {
        let store = self.shared.get();
        let busy: Vec<_> = store
            .runs
            .iter()
            .filter(|run| !run.phase.over() && !run.quote.setup.temporary)
            .map(|run| volume_name(&store.install, &run.id))
            .collect();
        let account = store.account;
        let mut volumes = store.volumes;
        volumes.retain(|v| v.id.is_none() && v.account == account && !busy.contains(&v.name));
        let mut loose = store.loose;
        loose.retain(|l| l.account == account);
        (loose, volumes)
    }

    fn unsettled(&self) -> bool {
        let (loose, volumes) = self.open_ends();
        !loose.is_empty() || !volumes.is_empty()
    }

    /// Looks for them once a minute, and removes the pods.
    fn tidy(&mut self) {
        let now = self.world.now();
        if now - self.tidied < 60 {
            return;
        }
        let (loose, volumes) = self.open_ends();
        self.tidy_refused = false;
        if loose.is_empty() && volumes.is_empty() {
            return;
        }
        self.tidied = now;
        for loose in loose {
            // Without an answer it stays in the list and is looked for again.
            match self.remove_all(&loose.run, &loose.name) {
                Ok(false) if loose.until < now => {
                    let _ = self.shared.change(|store| {
                        // This round may have just settled it.
                        let held = store
                            .loose
                            .iter()
                            .any(|l| l.name == loose.name && !l.nothing);
                        store.loose.retain(|l| l.name != loose.name);
                        let mut runs = store.runs.iter_mut().chain(&mut store.past);
                        if let Some(run) = runs.find(|run| run.id == loose.run) {
                            run.unseen |= held;
                        }
                        Ok(())
                    });
                }
                Err(Halt::Refused(_)) => self.tidy_refused = true,
                _ => {}
            }
        }
        for volume in volumes {
            let Ok(found) = self.find_volume(&volume.name) else {
                continue;
            };
            if found.is_some() || volume.asked_at + DAY < now {
                let _ = self.name_volume(&volume.name, found);
            }
        }
    }

    /// Given up on, but looked for until nothing can come from it any more.
    fn watch_for(&self, run: &Run, name: &str, until: i64) -> Step {
        self.watch(run, name, until, false)
    }

    /// `nothing`: Runpod said that nothing came of it, so only a pod that turns up costs money.
    fn watch(&self, run: &Run, name: &str, until: i64, nothing: bool) -> Step {
        self.shared
            .hold(|store| {
                if !store.loose.iter().any(|l| l.name == name) {
                    store.loose.push(Loose {
                        name: name.into(),
                        run: run.id.clone(),
                        account: store.account.clone(),
                        until,
                        nothing,
                        ..Loose::default()
                    });
                }
                Ok(())
            })
            .map_err(save)
    }

    /// As `watch_for`, for a pod that was asked for without an answer.
    fn give_up(&self, run: &Run, record: &PodRecord) -> Step {
        // The stop time is saved right before the call, so without one Runpod was never asked.
        let Some(stop_at) = record.stop_at else {
            return self.drop_record(run, &record.name);
        };
        // Its own stop time holds even if no one ever sees it.
        let until = stop_at.max(self.world.now()) + UNANSWERED;
        self.watch_for(run, &record.name, until)?;
        self.mark_ended(run, &record.name)
    }

    fn stop_for(&self, run: &Run, reason: StopReason) -> Step {
        let now = self.world.now();
        self.edit(&run.id, |run| {
            run.set_phase(Phase::Stopping, now);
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
        } else if end_of(run) <= soon {
            StopReason::Time
        } else if run.phase == Phase::Ready && quiet <= soon {
            StopReason::Quiet
        } else {
            StopReason::Runpod
        }
    }

    fn round(&mut self, run: &Run) -> Step {
        // Fresh use can prevent a quiet stop. Never wait for it past a hard deadline.
        let now = self.world.now();
        if run.phase == Phase::Ready
            && run.stop_wanted.is_none()
            && rules::hard_end(
                end_of(run),
                rules::limit_time(&run.pods, run.limit_usd, now),
            ) > now
        {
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
                    end_of(run),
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
        if run.quote.setup.temporary {
            return self.enter(run, Phase::WaitingGpu, None);
        }
        let next = if run.quote.needs_download {
            Phase::Downloading
        } else {
            Phase::WaitingGpu
        };
        if run.quote.volume_id.is_some() {
            return self.enter(run, next, None);
        }
        let store = self.shared.get();
        let name = volume_name(&store.install, &run.id);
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
                    // A second call could make a second one, and both would cost every month.
                    None if asked.is_some_and(|at| self.world.now() - at < UNANSWERED) => {
                        return Err(save("Waiting for Runpod's answer about the storage".into()))
                    }
                    None if asked.is_some() => {
                        return Err(Halt::Fail("Runpod never said whether it made the storage. Should it turn up, ask in the chat what is stored.".into()))
                    }
                    None => {
                        let size = f64::from(run.quote.setup.volume_gb.max(1));
                        let said = run.quote.storage_month;
                        let month = self.world.prices(&run.quote)?.volume_gb_month * size;
                        if rules::dearer(said, month) {
                            return Err(went_up("The storage", said, month, "a month"));
                        }
                        let gb_month = said / size;
                        self.may_pay(run)?;
                        // Saved first: a crash during the call must not lose storage that costs money.
                        let asked_at = self.world.now();
                        self.before_paying(&run.id, |store| {
                            store.volumes.retain(|v| v.name != name);
                            store.volumes.push(OwnVolume {
                                id: None,
                                name: name.clone(),
                                size_gb: run.quote.setup.volume_gb,
                                data_center: run.quote.data_center.clone(),
                                gb_month,
                                models: vec![],
                                made_for: pod::model_key(&run.quote.setup),
                                account: store.account.clone(),
                                asked_at,
                            });
                        })?;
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
                if let Some(run) = store.live_mut(&run.id) {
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
            rules::hard_end(end_of(run), limit),
            now,
        )
    }

    /// Asked right before every call that costs money: a click or a limit may have come since.
    fn may_pay(&self, run: &Run) -> Step {
        let now = self.world.now();
        let still = self.run().is_some_and(|other| {
            let limit = rules::limit_time(&other.pods, other.limit_usd, now);
            other.id == run.id
                && other.phase == run.phase
                && other.stop_wanted.is_none()
                && rules::hard_end(end_of(&other), limit) - now >= 2 * rules::STOP_DELAY
        });
        if still {
            Ok(())
        } else {
            Err(save("It is turning off".into()))
        }
    }

    /// Why a new pod of this kind is not worth starting any more.
    fn too_late(&self, run: &Run, kind: PodKind) -> Option<StopReason> {
        let now = self.world.now();
        if rules::seconds_left(&run.pods, run.limit_usd, self.rate(run, kind), now) < MIN_LEFT {
            Some(StopReason::Limit)
        } else if run.phase != Phase::Queued && end_of(run) - now < MIN_LEFT {
            Some(StopReason::Time)
        } else {
            None
        }
    }

    fn plan_pod(&self, run: &Run, kind: PodKind, name: &str) -> Step<NewPod> {
        let setup = &run.quote.setup;
        let volume = if setup.temporary {
            None
        } else {
            let id = run
                .quote
                .volume_id
                .clone()
                .ok_or_else(|| Halt::Fail("The storage is missing".into()))?;
            Some((id, pod::VOLUME_PATH.into()))
        };
        let base = NewPod {
            name: name.into(),
            image: String::new(),
            args: vec![],
            env: vec![],
            disk_gb: 0,
            ports: vec![],
            volume,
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
                    env: pod::download_env(setup).map_err(Halt::Fail)?,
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
                    // Runpod may take a minute and a half to stop it.
                    let most = (left / 60).min(i64::from(setup.max_minutes)) - 3;
                    pod::Guard {
                        minutes: most.clamp(1, QUEUE_GUARD_MINUTES),
                        most: most.max(1),
                        rate: said - run.quote.disk_hour,
                    }
                });
                let (image, args, secret) = match setup.kind {
                    Kind::Text => (
                        pod::SERVE_IMAGE,
                        pod::serve_command(),
                        Some(self.world.model_secret(run).map_err(Halt::Fail)?),
                    ),
                    Kind::Image => (pod::COMFY_IMAGE, pod::comfy_command(), None),
                };
                NewPod {
                    image: image.into(),
                    args,
                    env: pod::serve_env(
                        setup,
                        gpu,
                        &self.world.public_key(&run.id).map_err(Halt::Fail)?,
                        secret,
                        guard,
                    )
                    .map_err(Halt::Fail)?,
                    disk_gb: pod::serve_disk_gb(setup, run.quote.model_bytes),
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
            .rfind(|p| p.kind == kind && p.ended_at.is_none() && !p.late)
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
                    paid: 0.0,
                    rate_from: None,
                    late: false,
                    confirmed: false,
                };
                // Saved before asking: this is how a crash finds the pod again.
                self.before_paying(&run.id, |store| {
                    if let Some(run) = store.live_mut(&run.id) {
                        run.pods.push(record.clone());
                    }
                })?;
                return self.ask_for_pod(&record);
            }
        };
        match &record.id {
            Some(id) => match self.world.pod(id) {
                Ok(view) => Ok(Some(view)),
                Err(ApiError::NotFound) if self.just_asked(&record) => {
                    Err(save("Waiting for Runpod to show the new machine".into()))
                }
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
                    None if self.just_asked(&record) => Ok(None),
                    // Same name and same body, so Runpod gives the first pod again.
                    None => self.ask_for_pod(&record),
                }
            }
        }
    }

    /// Removes a pod from a call that was given up on, should it have come after all.
    fn clear_late(&self, run: &Run) -> Step<bool> {
        let mut late = run
            .pods
            .iter()
            .filter(|p| p.id.is_none() && p.ended_at.is_some())
            .peekable();
        if late.peek().is_none() {
            return Ok(false);
        }
        let pods = self.world.pods()?;
        let mut found = false;
        for record in late {
            if pods
                .iter()
                .any(|p| p.name == record.name && p.status != "TERMINATED")
            {
                found |= self.remove_all(&run.id, &record.name)?;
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
        let now = self.world.now();
        if let Some(first) = record.stop_at {
            if first < now + 2 * rules::STOP_DELAY {
                // Too late to repeat it word for word. Once that stop time is over, its pod is too.
                if first + SETTLE < now {
                    // It may have cost money unseen, so this run does not rent another one.
                    return Err(Halt::Fail(
                        "Runpod never said whether it started the pod".into(),
                    ));
                }
                return Err(save("Waiting for Runpod's answer".into()));
            }
            // A repeat must be the same request, or Runpod takes it for another one.
            plan.stop_at = Some(first);
        }
        if let Err(halt) = self.may_pay(run) {
            if record.stop_at.is_none() {
                self.drop_record(run, &record.name)?;
            }
            return Err(halt);
        }
        self.before_paying(&run.id, |store| {
            let mut pods = store
                .live_mut(&run.id)
                .into_iter()
                .flat_map(|run| &mut run.pods);
            if let Some(record) = pods.find(|p| p.name == record.name) {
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
            // Not now, which says nothing about an earlier call.
            Err(error @ ApiError::Busy { .. }) if record.stop_at.is_some() => Err(error.into()),
            // Runpod holds an earlier call with this name.
            Err(ApiError::Conflict(_)) => {
                if record.stop_at.is_none() {
                    // Not one of this run. Should a pod still turn up it is removed.
                    let record = PodRecord {
                        stop_at: plan.stop_at,
                        ..record.clone()
                    };
                    self.give_up(run, &record)?;
                }
                // Else its pod is somewhere, so no second one until it is found or its time is over.
                Ok(None)
            }
            // An earlier call got no answer, so its pod may still turn up, and this run does not
            // rent another one. Turning off looks for it.
            Err(error) if record.stop_at.is_some() => Err(Halt::Fail(format!(
                "Runpod never said whether it started the pod, then said no: {error}"
            ))),
            Err(error) => {
                // A clear no to the first call: nothing was made.
                self.drop_record(run, &record.name)?;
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
        let asks = view.cost_hour
            + match kind {
                PodKind::Download => 0.0,
                PodKind::Gpu => run.quote.disk_hour,
            };
        if asks > said + 0.01 {
            return Err(Halt::Fail(format!(
                "Runpod charges ${asks:.2} an hour for this pod, and the card said ${said:.2}. It was turned off."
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
            let mut pods = run.pods.iter_mut();
            if let Some(record) = pods.find(|p| p.name == name && p.ended_at.is_none()) {
                record.ended_at = Some(now);
                record.confirmed = true;
            }
        })
    }

    /// Removes a pod and says whether Runpod confirmed it.
    fn end_pod(&self, run: &Run, name: &str, id: &str) -> Step<bool> {
        let off = match self.world.pod(id) {
            Err(ApiError::NotFound) => {
                if run
                    .pods
                    .iter()
                    .any(|p| p.name == name && self.just_asked(p))
                {
                    // Maybe only not shown yet, so it is not off yet either.
                    self.world.delete_pod(id)?;
                    return Ok(false);
                }
                self.mark_gone(run, name)?;
                return Ok(true);
            }
            Ok(view) => gone(&view.status),
            Err(_) => false,
        };
        // Also one that is off already: its disk costs money, so it counts as open until it is gone.
        self.world.delete_pod(id)?;
        let ended = match self.world.pod(id) {
            Err(ApiError::NotFound) => true,
            Ok(view) => view.status == "TERMINATED",
            Err(error) => return Err(error.into()),
        };
        match (ended, off) {
            (true, true) => self.mark_gone(run, name)?,
            (true, false) => self.mark_ended(run, name)?,
            (false, _) => {}
        }
        Ok(ended)
    }

    /// Moves Runpod's own stop time. Runpod's answer is the truth, not our record of it.
    fn keep_lease(&mut self, run: &Run, view: &PodView) -> Step {
        // A price that changes while it runs counts for the limit, from now on.
        let now = self.world.now();
        let known = self.priced.take().filter(|(id, _)| *id == view.id);
        let rate = view.cost_hour
            + match run.phase {
                Phase::Downloading => 0.0,
                _ => run.quote.disk_hour,
            };
        let ours = |p: &PodRecord| p.id.as_deref() == Some(view.id.as_str());
        if run.pods.iter().any(|p| ours(p) && rate > p.rate + 1e-6) {
            // Holds on a full disk too, or the stop time would stay where the old price put it.
            let raise = |store: &mut Store| {
                let pods = store.live_mut(&run.id).into_iter();
                if let Some(record) = pods.flat_map(|run| &mut run.pods).find(|p| ours(p)) {
                    // Since when is not known, so it counts from the last time the old price was seen.
                    let from = record.rate_from.unwrap_or(record.asked_at);
                    let from = known.map_or(from, |(_, at)| at.max(from));
                    record.paid = rules::cost(record, from);
                    record.rate_from = Some(from);
                    record.rate = rate;
                }
                Ok(())
            };
            self.shared.hold(raise).map_err(save)?;
        }
        // A reading from a moment ago says nothing about now.
        let read = self.view.as_ref().filter(|(seen, _)| seen.id == view.id);
        self.priced = Some((view.id.clone(), read.map_or(now, |(_, at)| *at)));
        let run = self.run().unwrap_or_else(|| run.clone());
        if run.stop_wanted.is_some() && view.stop_at.is_some() {
            // Clicked while this round was busy: never longer after that.
            return Ok(());
        }
        let wanted = self.lease_for(&run);
        let limit = rules::limit_time(&run.pods, run.limit_usd, self.world.now());
        let mut stop_at = view.stop_at;
        if rules::should_move(view.stop_at, wanted) {
            match self.world.set_stop_at(&view.id, wanted) {
                Ok(()) => stop_at = Some(wanted),
                // Stopped or busy just now: the next reading tells.
                Err(ApiError::Conflict(_)) => {}
                Err(error @ ApiError::Busy { .. }) => return Err(error.into()),
                // A limit that can't be set on Runpod's side would not hold without this Mac.
                Err(ApiError::Rejected { .. } | ApiError::Unauthorized(_))
                    if view.stop_at.is_none_or(|at| at > wanted) =>
                {
                    return Err(Halt::Fail(
                        "Runpod refused the shut-off time, so the pod was turned off".into(),
                    ))
                }
                Err(error @ ApiError::Unauthorized(_)) => return Err(error.into()),
                Err(error) => return Err(Halt::Later(error.to_string())),
            }
        }
        let why = stop_at
            .filter(|_| run.phase == Phase::Ready)
            .map(|at| rules::off_why(at, end_of(&run), limit));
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
        let status = self
            .ask(id, pod::ASK_STATUS)?
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(serde_json::Value::Null);
        if status["selfStop"] == true {
            self.shared
                .hold(|store| {
                    let live = self
                        .run_id
                        .as_deref()
                        .is_some_and(|id| store.live(id).is_some());
                    if live {
                        // Proven for the account, so for every run on it.
                        store.self_stop_proven = true;
                        for run in &mut store.runs {
                            run.self_stop_proven = true;
                        }
                    }
                    Ok(())
                })
                .map_err(save)?;
        }
        Ok(status)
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
        if run.quote.setup.temporary {
            return self.enter(run, Phase::WaitingGpu, None);
        }
        let key = pod::model_key(&run.quote.setup);
        let volumes = self.shared.get().volumes;
        // Done, but the answer to the delete was lost: never a second machine for the same files.
        if volumes
            .iter()
            .any(|v| v.id.is_some() && v.id == run.quote.volume_id && v.models.contains(&key))
        {
            return self.downloaded();
        }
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
        if !live {
            if let Some(reason) = self.too_late(run, PodKind::Download) {
                return self.stop_for(run, reason);
            }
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
        match status["state"].as_str() {
            Some("done") => {
                let volume = run.quote.volume_id.clone();
                self.shared
                    .change(|store| {
                        if let Some(own) = store.volumes.iter_mut().find(|v| v.id == volume) {
                            if !own.models.contains(&key) {
                                own.models.push(key);
                            }
                        }
                        Ok(())
                    })
                    .map_err(save)?;
                self.downloaded()
            }
            Some("failed") => {
                let why = status["reason"].as_str().unwrap_or("no reason given");
                let why = format!("The download failed: {why}");
                self.fail_with_log(run, &view.id, &why)
            }
            _ => self.download_progress(run, &view.id, &status),
        }
    }

    fn download_progress(&mut self, run: &Run, id: &str, status: &serde_json::Value) -> Step {
        let now = self.world.now();
        let done = status["done"].as_u64().unwrap_or(0);
        // A new machine, and the first look after a while away, start the clock again.
        let last = self.download.take().filter(|(pod, ..)| pod == id);
        let (pod, best, since) = last.unwrap_or_else(|| (id.into(), 0, now));
        if done > best {
            self.download = Some((pod, done, now));
        } else if now - since > STALL_TIMEOUT {
            return self.fail_with_log(run, id, "The download made no progress for 15 minutes");
        } else {
            self.download = Some((pod, best, since));
        }
        let total = status["total"].as_u64().unwrap_or(0);
        let progress = (total > 0).then(|| (done as f64 / total as f64).clamp(0.0, 1.0));
        let update = |run: &mut Run| {
            if run.quote.setup.temporary {
                run.progress = progress.or(run.progress).or(Some(0.0));
                // A missed reading may hide that loading began, so it doesn't move the clock.
                if status["state"] == "downloading" {
                    run.set_phase(Phase::Loading, now);
                }
            } else {
                run.progress = progress;
            }
        };
        // Save the first reading so a restart knows the load clock has not started.
        if run.quote.setup.temporary && run.progress.is_none() {
            return self.edit(&run.id, update);
        }
        self.shared.note_live(&run.id, update);
        Ok(())
    }

    fn downloaded(&mut self) -> Step {
        // Read again: the machine may have been found in this very round.
        let run = self.run().ok_or_else(|| save("The run ended".into()))?;
        let mut open = false;
        for record in run.pods.iter().filter(|p| p.ended_at.is_none()) {
            match &record.id {
                Some(id) => open |= !self.end_pod(&run, &record.name, id)?,
                None => self.give_up(&run, record)?,
            }
        }
        if open {
            return Ok(());
        }
        self.download = None;
        self.enter(&run, Phase::WaitingGpu, None)
    }

    // GPU

    fn waiting_gpu(&mut self, run: &Run) -> Step {
        let asked = run
            .pods
            .iter()
            .any(|p| p.kind == PodKind::Gpu && p.ended_at.is_none() && !p.late);
        if !asked {
            if let Some(reason) = self.too_late(run, PodKind::Gpu) {
                return self.stop_for(run, reason);
            }
        }
        if self.ensure_pod(run, PodKind::Gpu)?.is_some() {
            self.enter(run, Phase::Starting, None)?;
        }
        Ok(())
    }

    fn queued(&mut self, run: &Run) -> Step {
        let name = run
            .queued_name
            .clone()
            .ok_or_else(|| Halt::Fail("The place in the queue is missing".into()))?;
        let place = match &run.queued_id {
            Some(id) => match self.world.queued(id) {
                Err(ApiError::NotFound) => None,
                view => Some(view?),
            },
            None if run.queue_asked.is_none() => return self.join_queue(run, &name),
            None => {
                let place = self.world.find_queued(&name)?.into_iter().next();
                if let Some(place) = &place {
                    self.edit(&run.id, |run| run.queued_id = Some(place.id.clone()))?;
                }
                place
            }
        };
        let Some(place) = place else {
            // Runpod no longer has the place, or never answered: the pod may be there already.
            let pods = self.world.pods()?;
            if let Some(pod) = pods
                .iter()
                .find(|p| p.name == name && p.status != "TERMINATED")
            {
                return self.take_queued(run, &name, pod);
            }
            if let Some(id) = &run.queued_id {
                if self.just_missing(id) {
                    return Err(save("Waiting for Runpod's queue".into()));
                }
                // The list may be behind: looked for a while longer, so it can't stay on unseen.
                self.watch_for(run, &name, self.world.now() + UNANSWERED)?;
                // A GPU may have come and gone unseen, so this run does not rent another one.
                return Err(Halt::Fail("Runpod lost the place in the queue".into()));
            }
            let waited = self.world.now() - run.queue_asked.unwrap_or(run.since);
            if waited > SETTLE && run.note.is_none() {
                // Asking again could rent two GPUs.
                let note = "Runpod has not said whether you are in the queue. You can turn it off and start again.";
                self.edit(&run.id, |run| run.note = Some(note.into()))?;
            }
            return Ok(());
        };
        match (place.status.as_str(), &place.pod_id) {
            ("DEPLOYED", Some(id)) => match self.world.pod(id) {
                Ok(pod) => self.take_queued(run, &name, &pod),
                Err(ApiError::NotFound) => {
                    if self.just_missing(id) {
                        // Maybe only the reading is behind, and another Start would pay twice.
                        return Err(save("Waiting for the GPU from the queue".into()));
                    }
                    // It may have cost money unseen, so this run does not rent another one.
                    Err(Halt::Fail("The GPU came and was gone again".into()))
                }
                Err(error) => Err(error.into()),
            },
            ("FAILED", _) => {
                let why = place.failure.unwrap_or_else(|| "no reason given".into());
                self.leave_queue(run, format!("Runpod's queue gave up: {why}"))
            }
            ("EXPIRED" | "CANCELLED", _) => {
                self.leave_queue(run, "The wait in the queue ended".into())
            }
            _ => Ok(()),
        }
    }

    /// Asked only once: the queue takes no repeat key, so a second call could rent a second GPU.
    fn join_queue(&mut self, run: &Run, name: &str) -> Step {
        if let Some(reason) = self.too_late(run, PodKind::Gpu) {
            return self.stop_for(run, reason);
        }
        let mut plan = self.plan_pod(run, PodKind::Gpu, name)?;
        plan.stop_at = None;
        plan.run_once = false;
        plan.queue_until = Some(run.end_by);
        self.may_pay(run)?;
        let now = self.world.now();
        self.before_paying(&run.id, |store| {
            if let Some(run) = store.live_mut(&run.id) {
                run.queue_asked = Some(now);
            }
        })?;
        match self.world.create_pod(&plan) {
            Ok(Created::Queued(id)) => self.edit(&run.id, |run| run.queued_id = Some(id)),
            Ok(Created::Pod(pod)) => self.take_queued(run, name, &pod),
            Err(error @ (ApiError::Unclear(_) | ApiError::Offline(_))) => Err(error.into()),
            Err(error @ ApiError::Busy { .. }) => {
                // A clear "not now".
                self.edit(&run.id, |run| run.queue_asked = None)?;
                Err(error.into())
            }
            Err(error) => self.leave_queue(run, format!("Runpod's queue said no: {error}")),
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
        let record = self.queued_record(run, name, pod);
        // All at once: from here on every limit counts, whatever fails next.
        self.edit(&run.id, |run| {
            run.end_by = record.asked_at + i64::from(run.quote.setup.max_minutes) * 60;
            run.pods.push(record);
            run.queued_id = None;
            run.queued_name = None;
            run.queue_asked = None;
            run.set_phase(Phase::Starting, now);
            run.last_active = now;
            run.note = None;
            run.progress = None;
        })?;
        let run = self.run().ok_or_else(|| save("The run ended".into()))?;
        // The price first: a no ends the run.
        self.check_cost(&run, PodKind::Gpu, pod)?;
        self.keep_lease(&run, pod)
    }

    fn queued_record(&self, run: &Run, name: &str, pod: &PodView) -> PodRecord {
        let now = self.world.now();
        PodRecord {
            name: name.into(),
            id: Some(pod.id.clone()),
            kind: PodKind::Gpu,
            asked_at: pod.started_at.unwrap_or(now).min(now),
            tried_at: now,
            ended_at: None,
            rate: self
                .rate(run, PodKind::Gpu)
                .max(pod.cost_hour + run.quote.disk_hour),
            stop_at: pod.stop_at,
            paid: 0.0,
            rate_from: None,
            late: false,
            confirmed: false,
        }
    }

    /// Gives up every place in the queue with this name and removes every pod that has it.
    /// Says whether there was one. The pods are written down, so they count as spent.
    fn remove_all(&self, run_id: &str, name: &str) -> Step<bool> {
        let mut halted = None;
        // The pods are looked for even when the queue gives no answer.
        let places = self.world.find_queued(name).unwrap_or_else(|error| {
            halted = Some(error);
            vec![]
        });
        for place in places.iter().filter(|p| p.status == "QUEUED") {
            // A place that can't be given up may be a pod by now, so look for that in any case.
            if let Err(error) = self.world.cancel_queued(&place.id) {
                halted = Some(error);
            }
        }
        let mut pods = self.world.pods()?;
        pods.retain(|p| p.name == name);
        let mut coming = false;
        // The queue may know it before the list does.
        for id in places.iter().filter_map(|p| p.pod_id.as_ref()) {
            if !pods.iter().any(|p| p.id == *id) {
                match self.world.pod(id) {
                    Ok(pod) => pods.push(pod),
                    Err(ApiError::NotFound) => {
                        coming |= !self.known_gone(id) && self.just_missing(id);
                    }
                    Err(error) => halted = Some(error),
                }
            }
        }
        pods.retain(|p| p.status != "TERMINATED");
        for pod in &pods {
            self.unseen.borrow_mut().remove(&pod.id);
        }
        for pod in &pods {
            self.write_down(run_id, name, pod, None)?;
            self.world.delete_pod(&pod.id)?;
            let gone = match self.world.pod(&pod.id) {
                Err(ApiError::NotFound) => true,
                Ok(view) => view.status == "TERMINATED",
                Err(error) => return Err(error.into()),
            };
            if gone {
                self.write_down(run_id, name, pod, Some(self.world.now()))?;
            }
        }
        // Deleted earlier, but the answer to that was lost.
        if let Some(run) = self.shared.get().live(run_id).cloned() {
            let open = |p: &&PodRecord| p.late && p.name == name && p.ended_at.is_none();
            for id in run.pods.iter().filter(open).filter_map(|p| p.id.as_ref()) {
                if !pods.iter().any(|p| p.id == *id) {
                    self.end_pod(&run, name, id)?;
                }
            }
        }
        coming |= self.settle_late(run_id, name, &pods)?;
        match halted {
            Some(error) => Err(error.into()),
            None => Ok(coming || !pods.is_empty() || places.iter().any(|p| p.status == "QUEUED")),
        }
    }

    /// As above, for a run that is over: once its late pods are gone, only what they
    /// cost counts. Says whether one the list left out is still there.
    fn settle_late(&self, run_id: &str, name: &str, on: &[PodView]) -> Step<bool> {
        let store = self.shared.get();
        let held = store.loose.iter().any(|l| l.name == name && !l.nothing);
        let Some(run) = store.past.iter().find(|r| r.id == run_id && held) else {
            return Ok(false);
        };
        let late = |p: &PodRecord| p.late && p.name == name;
        if !run.pods.iter().any(late) {
            return Ok(false);
        }
        let open = run.pods.iter().filter(|p| late(p) && !p.confirmed);
        let ids: Vec<_> = open.filter_map(|p| p.id.as_ref()).collect();
        if ids.iter().any(|id| on.iter().any(|p| p.id == **id)) {
            return Ok(false);
        }
        for id in ids {
            match self.world.pod(id) {
                // Runpod's reading may be behind, so once is not enough.
                Err(ApiError::NotFound) if self.just_missing(id) => return Ok(true),
                Err(ApiError::NotFound) => {}
                Ok(view) if view.status == "TERMINATED" => {}
                Ok(_) => {
                    self.unseen.borrow_mut().remove(id);
                    self.world.delete_pod(id)?;
                    return Ok(true);
                }
                Err(error) => return Err(error.into()),
            }
        }
        let now = self.world.now();
        self.shared
            .hold(|store| {
                // Nobody saw when it went, so count the longest it can have run.
                if let Some(run) = store.past.iter_mut().find(|r| r.id == run_id) {
                    for pod in run.pods.iter_mut().filter(|p| late(p) && !p.confirmed) {
                        let seen = pod.ended_at.unwrap_or(now);
                        let last = pod.stop_at.map_or(now, |at| now.min(at + SETTLE));
                        pod.ended_at = Some(last.max(seen));
                        pod.confirmed = true;
                    }
                    run.spent_usd = rules::spent(&run.pods, now);
                }
                for loose in store.loose.iter_mut().filter(|l| l.name == name) {
                    loose.nothing = true;
                }
                Ok(())
            })
            .map_err(save)?;
        Ok(false)
    }

    /// Puts a pod that was found by its name in the run it belongs to, also when that run is over.
    fn write_down(&self, run_id: &str, name: &str, pod: &PodView, ended: Option<i64>) -> Step {
        let now = self.world.now();
        self.shared
            .hold(|store| {
                // It did come, so what it was allowed to spend is held until it is gone.
                for loose in store.loose.iter_mut().filter(|l| l.name == name) {
                    loose.nothing = ended.is_some();
                }
                let mut runs = store.runs.iter_mut().chain(&mut store.past);
                let Some(run) = runs.find(|run| run.id == run_id) else {
                    return Ok(());
                };
                let id = Some(&pod.id);
                if !run.pods.iter().any(|p| p.id.as_ref() == id) {
                    let mut record = self.queued_record(run, name, pod);
                    let asked = run
                        .pods
                        .iter()
                        .position(|p| p.name == name && p.id.is_none());
                    if let Some(asked) = asked {
                        let asked = run.pods.remove(asked);
                        record.kind = asked.kind;
                        record.rate = asked.rate.max(pod.cost_hour);
                    }
                    record.late = true;
                    run.pods.push(record);
                }
                // A run that is on counts it as running until it is gone.
                let over = run.phase.over();
                if let Some(record) = run.pods.iter_mut().find(|p| p.id.as_ref() == id) {
                    if ended.is_some() || over {
                        record.ended_at = Some(ended.unwrap_or(now));
                    }
                    record.confirmed = ended.is_some();
                }
                // Another with the same name may still be on.
                if run
                    .pods
                    .iter()
                    .any(|p| p.late && p.name == name && !p.confirmed)
                {
                    for loose in store.loose.iter_mut().filter(|l| l.name == name) {
                        loose.nothing = false;
                    }
                }
                run.spent_usd = rules::spent(&run.pods, now);
                Ok(())
            })
            .map_err(save)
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
            .rfind(|p| p.kind == PodKind::Gpu && p.ended_at.is_none() && !p.late)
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
            Err(ApiError::NotFound) if self.just_asked(record) => {
                Err(save("Waiting for Runpod to show the new GPU".into()))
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
            .open_link(run, ssh, &host_key)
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
        // Again, in case the app went down between finding the pod and looking at its price.
        self.check_cost(run, PodKind::Gpu, &view)?;
        let now = self.world.now();
        self.shared.note_live(&run.id, |run| run.last_active = now);
        self.keep_lease(run, &view)?;
        if now - run.since > START_TIMEOUT {
            return self.fail_with_log(run, &view.id, "The pod did not start within 25 minutes");
        }
        if view.status != "RUNNING" {
            return Ok(());
        }
        let status = self.ask_status(&view.id)?;
        if status["state"] == "failed" {
            let why = status["reason"]
                .as_str()
                .unwrap_or("The model program could not start");
            return self.fail_with_log(run, &view.id, why);
        }
        if status["state"] == "downloading" {
            if !run.quote.setup.temporary {
                self.enter(run, Phase::Loading, None)?;
            }
            self.download_progress(run, &view.id, &status)?;
            self.connect(run, &view)?;
            return Ok(());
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
        if status["state"] == "downloading" {
            self.download_progress(run, &view.id, &status)?;
            self.connect(run, &view)?;
            return Ok(());
        }
        let mut late = false;
        if run.progress.is_some() {
            // A lost status isn't proof the download ended. A healthy model is.
            let missing = status["state"].as_str().is_none();
            if missing && !(self.world.link_alive() && self.world.healthy(run)) {
                return self.download_progress(run, &view.id, &status);
            }
            self.download = None;
            let began = load_began(&status, run.since, now).unwrap_or(now);
            self.edit(&run.id, |run| {
                run.progress = None;
                run.set_phase(Phase::Loading, began);
            })?;
            if missing {
                return self.loaded(run, now);
            }
        } else {
            let open = run.pods.iter().filter(|pod| pod.ended_at.is_none());
            let asked = open.map(|pod| pod.asked_at).max().unwrap_or(run.since);
            // Later than we thought when a download was missed, earlier when loading was.
            let began = load_began(&status, asked, now).unwrap_or(run.since);
            if began != run.since {
                self.edit(&run.id, |run| run.set_phase(Phase::Loading, began))?;
            }
            late = now - began > LOAD_TIMEOUT;
        }
        let linked = self.connect(run, &view);
        if matches!(linked, Ok(true)) && self.world.healthy(run) {
            return self.loaded(run, now);
        }
        if late {
            // After a restart or sleep the link may be down or dead, and the model fine behind it.
            self.world.close_link();
            if now - *self.overdue.get_or_insert(now) > LINK_GRACE {
                let why = "The model did not load within 45 minutes";
                return self.fail_with_log(run, &view.id, why);
            }
        } else {
            self.overdue = None;
        }
        if run.quote.setup.kind == Kind::Text {
            self.load_progress(run, &view.id);
        }
        linked.map(|_| ())
    }

    fn load_progress(&mut self, run: &Run, id: &str) {
        let now = self.world.now();
        if run.warming
            || self
                .log_asked
                .as_ref()
                .is_some_and(|(pod, at)| pod == id && now - at < 15)
        {
            return;
        }
        self.log_asked = Some((id.into(), now));
        let shared = self.shared.clone();
        let run_id = run.id.clone();
        self.world.read_log(id, move |out| {
            if out.code != Some(0) || out.timed_out {
                return;
            }
            let Some((loaded, warming)) = rules::parse_load(&out.stdout) else {
                return;
            };
            shared.note_live(&run_id, |run| {
                if run.phase == Phase::Loading && run.progress.is_none() {
                    run.loaded = Some(loaded.max(run.loaded.unwrap_or_default()));
                    run.warming |= warming;
                }
            });
        });
    }

    fn loaded(&mut self, run: &Run, now: i64) -> Step {
        self.download = None;
        self.metrics = None;
        self.enter(run, Phase::Ready, None)?;
        self.edit(&run.id, |run| run.ready_at = Some(now))
    }

    fn read_metrics(&mut self, run: &Run) -> Step {
        let now = self.world.now();
        let linked = self.world.link_alive();
        let Some(after) = linked.then(|| self.world.metrics(run)).flatten() else {
            self.shared.note_live(&run.id, |run| {
                run.live.linked = false;
                run.live.tokens_per_second = 0.0;
            });
            return Ok(());
        };
        let before = self.metrics.as_ref();
        let used = rules::is_use(before.map(|(m, _)| m), &after);
        let speed = match (run.quote.setup.kind, before) {
            (Kind::Text, Some((m, at))) => rules::speed(m, &after, (now - at) as f64),
            _ => 0.0,
        };
        self.shared.note_live(&run.id, |run| {
            run.live.at = now;
            run.live.linked = true;
            run.live.running = after.running.max(0.0) as u32;
            run.live.waiting = after.waiting.max(0.0) as u32;
            run.live.tokens_per_second = speed;
            run.live.cache_use = after.cache;
            if used {
                run.last_active = run.last_active.max(now);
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
        } else if !self.world.healthy(run) && self.ask_status(&view.id)?["state"] == "failed" {
            return self.fail_with_log(run, &view.id, "The model program stopped");
        }
        Ok(())
    }

    // The end

    fn fail(&mut self, run: &Run, why: String) -> Result<(), ()> {
        self.world.close_link();
        let now = self.world.now();
        self.edit(&run.id, |run| {
            run.set_phase(Phase::Stopping, now);
            run.stop_reason = Some(StopReason::Failed);
            run.note = Some(why);
        })
        .map_err(|_| ())
    }

    fn stopping(&mut self, run: &Run) -> Step {
        self.world.close_link();
        let now = self.world.now();
        let mut open = false;
        let mut halted = None;
        // Known pods first: nothing else that fails may keep them on.
        for record in run.pods.iter().filter(|p| p.ended_at.is_none()) {
            if let Some(id) = &record.id {
                match self.end_pod(run, &record.name, id) {
                    Ok(ended) => open |= !ended,
                    Err(halt) => halted = Some(halt),
                }
            }
        }
        for rest in [Self::stop_queue, Self::stop_unanswered] {
            match rest(self, run) {
                Ok(left) => open |= left,
                Err(halt) => halted = Some(halt),
            }
        }
        // Never "off" without Runpod's word. Its own stop time still holds.
        match halted {
            Some(Halt::Fail(why)) => return Err(save(why)),
            Some(halt) => return Err(halt),
            None => {}
        }
        if open {
            return Ok(());
        }
        if !run.quote.setup.temporary {
            self.settle_volume(run)?;
        }
        self.world.forget_run(run);
        self.shared
            .hold(|store| {
                let at = store
                    .runs
                    .iter()
                    .position(|r| r.id == run.id)
                    .ok_or("The run is no longer there")?;
                // The cleanup found another one in the meantime: not over yet.
                let open = |p: &PodRecord| p.id.is_some() && p.ended_at.is_none();
                if store.runs[at].pods.iter().any(open) {
                    return Ok(());
                }
                let mut run = store.runs.remove(at);
                run.spent_usd = rules::spent(&run.pods, now);
                let phase = if run.stop_reason == Some(StopReason::Failed) {
                    Phase::Failed
                } else {
                    Phase::Stopped
                };
                run.set_phase(phase, now);
                run.ended_at = Some(now);
                run.stop_wanted = None;
                run.off_at = None;
                run.off_why = None;
                run.live = Live::default();
                run.progress = None;
                store.archive(run)
            })
            .map_err(save)?;
        self.metrics = None;
        self.view = None;
        self.download = None;
        Ok(())
    }

    /// Says whether something from the queue is still there.
    fn stop_queue(&self, run: &Run) -> Step<bool> {
        let Some(name) = &run.queued_name else {
            return Ok(false);
        };
        let now = self.world.now();
        if let Some(asked) = run.queue_asked {
            let cancelled = match &run.queued_id {
                Some(id) => self.world.cancel_queued(id),
                None => Ok(()),
            };
            // Also when that failed: the pod may be there by now.
            if self.remove_all(&run.id, name)? {
                return Ok(true);
            }
            match cancelled {
                Ok(()) | Err(ApiError::NotFound | ApiError::Conflict(_)) => {}
                Err(error) => return Err(error.into()),
            }
            if now - asked < SETTLE {
                // Runpod may not know its own place yet, so only its word that it is over counts.
                let over = match &run.queued_id {
                    Some(id) => self.world.queued(id).is_ok_and(|p| p.status == "CANCELLED"),
                    None => false,
                };
                if !over {
                    return Ok(true);
                }
            }
        }
        if run.queue_asked.is_some() {
            // Without an answer the place may still turn up until its own end.
            let until = match run.queued_id {
                Some(_) => now,
                None => run.end_by,
            };
            let nothing = match &run.queued_id {
                Some(id) => match self.world.queued(id) {
                    Ok(place) => {
                        place.pod_id.is_none()
                            && matches!(place.status.as_str(), "CANCELLED" | "EXPIRED" | "FAILED")
                    }
                    Err(_) => false,
                },
                None => false,
            };
            self.watch(run, name, until + UNANSWERED, nothing)?;
        }
        self.edit(&run.id, |run| {
            run.queued_name = None;
            run.queued_id = None;
            run.queue_asked = None;
        })?;
        Ok(false)
    }

    /// Pods from calls without an answer. Says whether one may still be there.
    fn stop_unanswered(&self, run: &Run) -> Step<bool> {
        let mut open = self.clear_late(run)?;
        for record in run
            .pods
            .iter()
            .filter(|p| p.id.is_none() && p.ended_at.is_none())
        {
            let pods = self.world.pods()?;
            match pods.into_iter().find(|p| p.name == record.name) {
                Some(view) => {
                    self.adopt(run, &record.name, &view)?;
                    open = true;
                }
                None if self.just_asked(record) => open = true,
                None => self.give_up(run, record)?,
            }
        }
        Ok(open)
    }

    /// Storage that was asked for without an answer costs money too. Not found in time,
    /// it stays in the list without an id and `tidy` goes on looking.
    fn settle_volume(&self, run: &Run) -> Step {
        let store = self.shared.get();
        let name = volume_name(&store.install, &run.id);
        let open = store
            .volumes
            .iter()
            .find(|v| v.name == name && v.id.is_none());
        let Some(open) = open else {
            return Ok(());
        };
        let found = self.find_volume(&name)?;
        if found.is_some() {
            return self.name_volume(&name, found);
        }
        if self.world.now() - open.asked_at < SETTLE {
            return Err(save("Making sure no storage was left behind".into()));
        }
        Ok(())
    }

    /// `None`: it is given up on.
    fn name_volume(&self, name: &str, id: Option<String>) -> Step {
        self.shared
            .change(|store| {
                match id {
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
        let runs: Vec<Run> = store.runs.iter().chain(&store.past).cloned().collect();
        let mut unknown = Vec::new();
        for pod in pods.into_iter().filter(|p| p.status != "TERMINATED") {
            let waiting = runs
                .iter()
                .filter_map(|run| run.queued_name.as_ref())
                .chain(
                    store
                        .loose
                        .iter()
                        .filter(|l| l.account == store.account)
                        .map(|l| &l.name),
                )
                .any(|name| *name == pod.name);
            if waiting {
                // No run shows this one any more, and it costs money until it is gone.
                let shown = |id: &str| store.runs.iter().any(|run| run.id == id);
                let left = |l: &&Loose| l.name == pod.name && l.account == store.account;
                if store.loose.iter().filter(left).any(|l| !shown(&l.run)) {
                    unknown.push(UnknownPod {
                        id: pod.id,
                        name: pod.name,
                        status: pod.status,
                        cost_hour: pod.cost_hour,
                    });
                }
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
            // A current worker owns its live pods, even if an old record has
            // the same name. Only the worker may change their stop times.
            if store.runs.iter().any(|run| {
                run.pods
                    .iter()
                    .any(|p| p.ended_at.is_none() && p.id.as_deref() == Some(&pod.id))
            }) {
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
