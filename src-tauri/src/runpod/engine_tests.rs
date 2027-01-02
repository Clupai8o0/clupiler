//! Plays Runpod, the pod and the clock. Money rules are checked after every round.
use super::*;
use crate::runpod::types::Step as RunStep;
use crate::runpod::{answer_ask, claim_telling, extend, start_run, to_tell, told, QUOTE_LIFE};
use std::collections::HashMap;
use std::sync::MutexGuard;

const T0: i64 = 1_800_000_000;
const HOST_KEY: &str =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJqkF0yQ3mXgM3T0o6K0t1C0v5zVbX6l9Wm2xN4rA1bQ";

#[derive(Clone)]
struct FakePod {
    view: PodView,
    made: i64,
    gpu: bool,
}

#[derive(Default)]
struct Play {
    now: i64,
    pods: Vec<FakePod>,
    volumes: Vec<VolumeView>,
    volume_reads: u32,
    queue: HashMap<String, QueuedView>,
    asked: Vec<NewPod>,
    deleted: Vec<String>,
    deleted_volumes: u32,
    sold_out: bool,
    offline: bool,
    /// The next create makes the pod but its answer is lost.
    lose_answer: bool,
    /// The next answer to a delete is lost, and it only then takes effect.
    lose_delete: bool,
    /// The lists fail, single pods still answer.
    lists_down: bool,
    /// Runpod asks to wait at the next create.
    busy: bool,
    /// Stop is clicked while the next lookup of a pod is under way.
    click_stop: Option<Shared>,
    /// Hold one request outside the world's lock until the test releases it.
    hang: Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>,
    /// Runpod refuses every new stop time.
    no_stop_at: bool,
    /// The queue's own list fails.
    queue_down: bool,
    /// The next create is refused as a repeat.
    conflict: bool,
    delete_sticks: bool,
    /// Deletes get no answer and do nothing.
    delete_fails: bool,
    status: serde_json::Value,
    log: String,
    log_reads: u32,
    log_fails: bool,
    delay_log: bool,
    delayed_log: Option<Box<dyn FnOnce() + Send>>,
    /// Runs right before a stopped run is put away.
    on_forget: Option<Box<dyn FnOnce() + Send>>,
    healthy: bool,
    linked: bool,
    metrics: Option<String>,
    pictures: Option<Metrics>,
    links: u32,
    /// Prices now, and what a new GPU pod then costs.
    gpu_price: f64,
    gpu_cost: f64,
    /// Runpod lists new things only later.
    slow_list: bool,
    /// Runpod refuses the next create for good.
    refuse: bool,
    exec_down: bool,
    /// The key may read, but not delete.
    read_only: bool,
}

#[derive(Clone)]
struct Fake(Arc<Mutex<Play>>);

impl Fake {
    fn play(&self) -> MutexGuard<'_, Play> {
        self.0.lock().unwrap()
    }
    /// Runpod's own clock work: a pod past its stop time stops, whatever the app does.
    fn pass(&self, seconds: i64) {
        let mut play = self.play();
        play.now += seconds;
        let now = play.now;
        for pod in &mut play.pods {
            if pod.view.stop_at.is_some_and(|at| at <= now) && pod.view.status == "RUNNING" {
                pod.view.status = "EXITED".into();
                pod.view.stop_at = None;
            }
        }
    }
}

impl Play {
    fn net(&self) -> Result<(), ApiError> {
        if self.offline {
            return Err(ApiError::Offline("no network".into()));
        }
        Ok(())
    }
    fn running(&self) -> usize {
        self.pods
            .iter()
            .filter(|p| p.view.status == "RUNNING")
            .count()
    }
}

impl World for Fake {
    fn now(&self) -> i64 {
        self.play().now
    }
    fn pods(&self) -> Result<Vec<PodView>, ApiError> {
        let play = self.play();
        play.net()?;
        if play.lists_down {
            return Err(ApiError::Busy { retry_after: 40 });
        }
        let (now, slow) = (play.now, play.slow_list);
        Ok(play
            .pods
            .iter()
            .filter(|p| !slow || now - p.made > 60)
            .map(|p| p.view.clone())
            .collect())
    }
    fn pod(&self, id: &str) -> Result<PodView, ApiError> {
        let hang = self.play().hang.take();
        if let Some((entered, release)) = hang {
            entered.send(()).unwrap();
            release
                .recv_timeout(std::time::Duration::from_secs(10))
                .unwrap();
        }
        let mut play = self.play();
        play.net()?;
        if let Some(shared) = play.click_stop.take() {
            let click = |store: &mut Store| {
                store.runs.first_mut().unwrap().stop_wanted = Some(StopReason::User);
                Ok(())
            };
            shared.change(click).unwrap();
        }
        play.pods
            .iter()
            .find(|p| p.view.id == id)
            .map(|p| p.view.clone())
            .ok_or(ApiError::NotFound)
    }
    fn create_pod(&self, pod: &NewPod) -> Result<Created, ApiError> {
        let mut play = self.play();
        play.net()?;
        play.asked.push(pod.clone());
        let gpu = matches!(pod.compute, Compute::Gpu { .. });
        if std::mem::take(&mut play.conflict) {
            return Err(ApiError::Conflict("key used with another body".into()));
        }
        if std::mem::take(&mut play.busy) {
            return Err(ApiError::Busy { retry_after: 5 });
        }
        if std::mem::take(&mut play.refuse) {
            return Err(ApiError::Rejected {
                status: 402,
                detail: "no balance".into(),
            });
        }
        // As Runpod: the same key with another body is a conflict, never a second pod.
        let first = play.asked.iter().find(|old| old.name == pod.name).cloned();
        if let Some(there) = play.pods.iter().find(|p| p.view.name == pod.name) {
            return if first.as_ref() == Some(pod) {
                Ok(Created::Pod(there.view.clone()))
            } else {
                Err(ApiError::Conflict("key used with another body".into()))
            };
        }
        if pod.queue_until.is_some() {
            let id = format!("q{}", play.asked.len());
            let view = QueuedView {
                id: id.clone(),
                name: pod.name.clone(),
                status: "QUEUED".into(),
                pod_id: None,
                failure: None,
            };
            play.queue.insert(id.clone(), view);
            if std::mem::take(&mut play.lose_answer) {
                return Err(ApiError::Unclear("timed out".into()));
            }
            return Ok(Created::Queued(id));
        }
        if gpu && play.sold_out {
            return Err(ApiError::NoCapacity("not enough".into()));
        }
        let view = PodView {
            id: format!("pod{}", play.asked.len()),
            name: pod.name.clone(),
            status: "RUNNING".into(),
            cost_hour: if gpu { play.gpu_cost } else { 0.1 },
            started_at: Some(play.now),
            stop_at: pod.stop_at,
            ssh: gpu.then(|| ("1.2.3.4".into(), 2222, "root".into())),
            gpu_use: vec![50, 50],
            gpu_memory: vec![90, 90],
            restarts: 0,
            last_exit: None,
        };
        let made = play.now;
        play.pods.push(FakePod {
            view: view.clone(),
            made,
            gpu,
        });
        if std::mem::take(&mut play.lose_answer) {
            return Err(ApiError::Unclear("timed out".into()));
        }
        Ok(Created::Pod(view))
    }
    fn set_stop_at(&self, id: &str, at: i64) -> Result<(), ApiError> {
        let mut play = self.play();
        play.net()?;
        assert!(at > play.now, "a stop time in the past");
        if play.no_stop_at {
            return Err(ApiError::Rejected {
                status: 422,
                detail: "no".into(),
            });
        }
        let pod = play
            .pods
            .iter_mut()
            .find(|p| p.view.id == id)
            .ok_or(ApiError::NotFound)?;
        if pod.view.status != "RUNNING" {
            return Err(ApiError::Conflict("not running".into()));
        }
        pod.view.stop_at = Some(at);
        Ok(())
    }
    fn delete_pod(&self, id: &str) -> Result<(), ApiError> {
        let mut play = self.play();
        play.net()?;
        if play.read_only {
            return Err(ApiError::Unauthorized("read only".into()));
        }
        if play.delete_fails {
            return Err(ApiError::Unclear("timed out".into()));
        }
        play.deleted.push(id.into());
        if !play.delete_sticks {
            play.pods.retain(|p| p.view.id != id);
        }
        if std::mem::take(&mut play.lose_delete) {
            return Err(ApiError::Unclear("timed out".into()));
        }
        Ok(())
    }
    fn exec(&self, id: &str, command: &[&str]) -> Result<ExecOut, ApiError> {
        let mut play = self.play();
        play.net()?;
        assert!(play.pods.iter().any(|p| p.view.id == id));
        if play.exec_down {
            return Err(ApiError::Unclear("bad gateway".into()));
        }
        let stdout = if command == pod::ASK_STATUS {
            play.status.to_string()
        } else if command == pod::ASK_HOST_KEY {
            HOST_KEY.into()
        } else {
            assert_eq!(command, pod::ASK_LOG);
            play.log_reads += 1;
            if play.log_fails {
                return Err(ApiError::Unauthorized("log refused".into()));
            }
            play.log.clone()
        };
        Ok(ExecOut {
            stdout,
            stderr: String::new(),
            code: Some(0),
            timed_out: false,
        })
    }
    fn read_log(&self, id: &str, report: impl FnOnce(ExecOut) + Send + 'static) {
        if let Ok(out) = self.exec(id, pod::ASK_LOG) {
            if self.play().delay_log {
                self.play().delayed_log = Some(Box::new(move || report(out)));
            } else {
                report(out);
            }
        }
    }
    fn find_queued(&self, name: &str) -> Result<Vec<QueuedView>, ApiError> {
        let play = self.play();
        play.net()?;
        if play.queue_down {
            return Err(ApiError::Busy { retry_after: 5 });
        }
        Ok(play
            .queue
            .values()
            .filter(|q| q.name == name)
            .cloned()
            .collect())
    }
    fn queued(&self, id: &str) -> Result<QueuedView, ApiError> {
        let play = self.play();
        play.net()?;
        play.queue.get(id).cloned().ok_or(ApiError::NotFound)
    }
    fn cancel_queued(&self, id: &str) -> Result<(), ApiError> {
        let mut play = self.play();
        play.net()?;
        // As Runpod: it stays in the list, and one that is over already does not change.
        if let Some(place) = play.queue.get_mut(id).filter(|p| p.status == "QUEUED") {
            place.status = "CANCELLED".into();
        }
        Ok(())
    }
    fn volumes(&self) -> Result<Vec<VolumeView>, ApiError> {
        let mut play = self.play();
        play.volume_reads += 1;
        play.net()?;
        if play.slow_list && play.now - T0 < 60 {
            return Ok(vec![]);
        }
        Ok(play.volumes.clone())
    }
    fn create_volume(&self, name: &str, gb: u32, place: &str) -> Result<VolumeView, ApiError> {
        let mut play = self.play();
        play.net()?;
        let volume = VolumeView {
            id: format!("vol{}", play.volumes.len() + 1),
            name: name.into(),
            size_gb: gb,
            data_center: place.into(),
        };
        play.volumes.push(volume.clone());
        if std::mem::take(&mut play.lose_answer) {
            return Err(ApiError::Unclear("timed out".into()));
        }
        Ok(volume)
    }
    fn prices(&self, _: &Quote) -> Result<Prices, ApiError> {
        let play = self.play();
        play.net()?;
        Ok(Prices {
            gpu_hour: Some(play.gpu_price),
            disk_hour: 0.01,
            download: Some(("cpu".into(), 0.1)),
            volume_gb_month: 0.07,
        })
    }
    fn public_key(&self, _: &str) -> Result<String, String> {
        Ok("ssh-ed25519 AAAA".into())
    }
    fn model_secret(&self, _: &Run) -> Result<String, String> {
        Ok("clp-secret".into())
    }
    fn open_link(&mut self, _: &Run, _: &(String, u16, String), _: &str) -> Result<(), String> {
        let mut play = self.play();
        if play.offline {
            return Err("no network".into());
        }
        play.linked = true;
        play.links += 1;
        Ok(())
    }
    fn link_alive(&mut self) -> bool {
        self.play().linked
    }
    fn close_link(&mut self) {
        self.play().linked = false;
    }
    fn healthy(&self, _: &Run) -> bool {
        let play = self.play();
        play.healthy && play.linked && !play.offline
    }
    fn metrics(&self, run: &Run) -> Option<Metrics> {
        let play = self.play();
        if !play.linked || play.offline {
            return None;
        }
        match run.quote.setup.kind {
            Kind::Text => play.metrics.as_deref().map(rules::parse_metrics),
            Kind::Image => play.pictures.clone(),
        }
    }
    fn forget_run(&self, _: &Run) {
        let then = self.play().on_forget.take();
        if let Some(then) = then {
            then();
        }
    }
}

#[path = "many_tests.rs"]
mod many;

struct Stage {
    engine: Engine<Fake>,
    cleanup: Engine<Fake>,
    fake: Fake,
    dir: PathBuf,
}

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn metrics(running: u32, tokens: u32) -> Option<String> {
    Some(format!(
        "vllm:num_requests_running{{m=\"x\"}} {running}\nvllm:num_requests_waiting 0\n\
         vllm:generation_tokens_total {tokens}\nvllm:prompt_tokens_total 1\n"
    ))
}

fn a_run(needs_download: bool) -> Run {
    let setup = Setup {
        kind: Kind::Text,
        id: "s".into(),
        name: "Test".into(),
        model: "org/model".into(),
        revision: "a".repeat(40),
        context_tokens: 8192,
        args: vec![],
        gpus: vec![GpuChoice {
            id: "GPU".into(),
            count: 2,
            args: vec![],
        }],
        volume_gb: 100,
        temporary: false,
        max_minutes: 120,
        quiet_minutes: 15,
        limit_usd: 20.0,
    };
    Run::new(
        "run1".into(),
        Quote {
            id: "q".into(),
            chat: None,
            made_at: T0,
            expires_at: T0 + QUOTE_LIFE,
            setup,
            gpu_index: 0,
            gpu_name: "GPU".into(),
            gpu_memory_gb: 96,
            stock: Stock::High,
            data_center: "DC".into(),
            model_bytes: 1_000_000,
            images: false,
            volume_id: (!needs_download).then(|| "vol0".into()),
            needs_download,
            gpu_hour: 4.0,
            disk_hour: 0.01,
            download_hour: 0.1,
            storage_month: 7.0,
            ready_minutes: (5, 10),
            estimate_usd: 8.1,
            limit_usd: 20.0,
            limit_minutes: 120,
            warnings: vec![],
        },
        T0,
    )
}

fn temporary_run() -> Run {
    let mut run = a_run(true);
    run.quote.setup.temporary = true;
    run.quote.data_center.clear();
    run.quote.model_bytes = 100_000_000_000;
    run.quote.download_hour = 0.0;
    run.quote.storage_month = 0.0;
    run
}

impl Stage {
    /// A fresh account with a card in each of two chats, before any paid call.
    fn cards() -> Self {
        let stage = Self::new(temporary_run());
        // Shared writes prune against the host clock. Start the fake clock there too.
        let now = crate::runpod::unix_now();
        stage.fake.play().now = now;
        stage
            .engine
            .shared
            .change(|store| {
                store.change_account(Some("mine".into()));
                let mut card = store.runs.pop().unwrap().quote;
                card.made_at = now;
                card.expires_at = now + QUOTE_LIFE;
                for chat in ["one", "two"] {
                    card.id = chat.into();
                    card.chat = Some(chat.into());
                    store.put_quote(card.clone());
                }
                Ok(())
            })
            .unwrap();
        stage
    }

    fn budget(&self, amount: f64) {
        self.engine
            .shared
            .change(|s| s.set_budget(amount, self.fake.now()))
            .unwrap();
    }

    fn start(&self, id: &str, chat: Option<&str>, balance: f64) -> Result<StartAnswer, String> {
        let store = self.engine.shared.get();
        let card = store.quotes.iter().find(|q| q.id == id).unwrap();
        let prices = self.fake.prices(card).unwrap();
        self.engine.shared.change(|s| {
            start_run(
                s,
                card,
                chat,
                &prices,
                balance,
                self.fake.now(),
                &crate::runpod::short_id(),
            )
        })
    }

    fn extend(&self, minutes: u32, limit: f64, chat: Option<&str>) -> Result<ExtendAnswer, String> {
        let id = self.run().id;
        self.engine
            .shared
            .change(|s| extend(s, &id, minutes, limit, chat, self.fake.now()))
    }

    fn new(run: Run) -> Self {
        let dir = std::env::temp_dir().join(format!("runpod-test-{}", uuid::Uuid::new_v4()));
        let shared = Shared::open(dir.join("runpod.json")).unwrap();
        shared
            .change(|store| {
                store.install = "mac1".into();
                store.runs.push(run);
                Ok(())
            })
            .unwrap();
        let fake = Fake(Arc::new(Mutex::new(Play {
            now: T0,
            gpu_price: 4.0,
            gpu_cost: 4.0,
            ..Play::default()
        })));
        Self {
            engine: Engine::new(fake.clone(), shared.clone(), Some("run1".into())),
            cleanup: Engine::new(fake.clone(), shared, None),
            fake,
            dir,
        }
    }

    /// As after a crash: everything in memory is gone, the file is what is left.
    fn relaunch(&mut self) {
        self.fake.play().linked = false;
        let shared = Shared::open(self.dir.join("runpod.json")).unwrap();
        self.engine = Engine::new(
            self.fake.clone(),
            shared.clone(),
            shared.get().runs.first().map(|r| r.id.clone()),
        );
        self.cleanup = Engine::new(self.fake.clone(), shared, None);
    }

    fn run(&self) -> Run {
        let store = self.engine.shared.get();
        store
            .runs
            .first()
            .or_else(|| store.past.first())
            .unwrap()
            .clone()
    }

    fn tick(&mut self) -> Option<u64> {
        let shared = &self.engine.shared;
        let id = shared.get().runs.first().map(|r| r.id.clone());
        if id != self.engine.run_id {
            self.engine = Engine::new(self.fake.clone(), shared.clone(), id.clone());
        }
        let cleanup = self.cleanup.step();
        if id.is_some() {
            // The worker wakes account cleanup as soon as its run is archived.
            self.engine.step().or_else(|| self.cleanup.step())
        } else {
            cleanup
        }
    }

    fn step(&mut self) {
        self.tick();
        let run = self.run();
        let play = self.fake.play();
        for pod in &play.pods {
            if pod.view.status == "RUNNING" && !pod.view.name.starts_with("other") {
                let at = pod.view.stop_at.expect("a pod of ours without a stop time");
                let end = run.end_by - rules::STOP_DELAY;
                assert!(at <= end.max(play.now + 5), "past the time");
                let hours = (at - pod.made) as f64 / 3600.0;
                let rate = if pod.gpu { 4.01 } else { 0.1 };
                assert!(hours * rate <= run.limit_usd, "past the spending limit");
            }
        }
    }

    fn until(&mut self, phase: Phase) {
        for _ in 0..40 {
            if self.run().phase == phase {
                return;
            }
            self.step();
            self.fake.pass(5);
        }
        panic!("never {phase:?}, still {:?}", self.run());
    }

    fn ready() -> Self {
        let mut stage = Self::new(a_run(false));
        {
            let mut play = stage.fake.play();
            play.healthy = true;
            play.metrics = metrics(0, 0);
        }
        stage.until(Phase::Ready);
        stage
    }
}

#[test]
fn the_old_file_keeps_its_live_pod_key_and_budget_until_the_stop_is_confirmed() {
    // Written by the single-run app's store::write, after five minutes on a fake GPU.
    let mut stage = Stage::ready();
    let path = stage.engine.shared.path.clone();
    std::fs::write(&path, include_bytes!("fixtures/runpod-v1.json")).unwrap();
    stage.relaunch();
    let run = stage.run();
    let record = &run.pods[0];
    assert_eq!(run.id, "d9a02423");
    assert_eq!(run.local_port, Some(43117));
    assert_eq!(run.model_key_name(), store::MODEL_KEY);
    assert!(run.started_by_budget);
    assert_eq!(stage.engine.shared.get().together_usd, 40.);
    assert_eq!(
        stage
            .engine
            .shared
            .get()
            .budget_view()
            .unwrap()
            .unwrap()
            .used_usd,
        20.
    );
    {
        let mut play = stage.fake.play();
        play.now = record.asked_at + 320;
        let pod = &mut play.pods[0];
        assert_eq!(Some(&pod.view.id), record.id.as_ref());
        pod.view.name = record.name.clone();
        pod.view.stop_at = record.stop_at;
        pod.made = record.asked_at;
    }
    stage.step();
    assert!(stage.fake.play().linked);
    assert!(stage.run().spent_usd > run.spent_usd);
    want_stop(&stage);
    // Old builds deserialize run as Option<Run> and refuse an unreadable file.
    #[derive(serde::Deserialize)]
    struct OldStore {
        #[serde(rename = "run")]
        _run: Option<Run>,
    }
    assert!(serde_json::from_slice::<OldStore>(include_bytes!("fixtures/runpod-v1.json")).is_ok());
    assert!(serde_json::from_slice::<OldStore>(&std::fs::read(&path).unwrap()).is_err());
    stage.relaunch();
    assert_eq!(stage.run().model_key_name(), store::MODEL_KEY);
    stage.until(Phase::Stopped);
    let store = store::read(&path).unwrap();
    assert!(store.runs.is_empty());
    assert_eq!(stage.fake.play().deleted, ["pod1"]);
    assert_eq!(store.past[0].id, run.id);
    let paid = store.budget_view().unwrap().unwrap().used_usd;
    assert!(paid >= store.past[0].spent_usd && paid < 0.40);
}

#[test]
fn two_models_reserve_together_and_keep_their_own_budget_rights() {
    let mut stage = Stage::cards();
    stage.budget(40.);
    stage
        .engine
        .shared
        .change(|s| {
            s.quotes[1].setup.model = "another/repo".into();
            Ok(())
        })
        .unwrap();
    let first = stage
        .start("one", Some("one"), 50.)
        .unwrap()
        .run_id
        .unwrap();
    assert!(stage
        .start("two", Some("two"), 23.99)
        .unwrap_err()
        .contains("balance"));
    let second = stage
        .start("two", Some("two"), 24.)
        .unwrap()
        .run_id
        .unwrap();
    stage.relaunch();
    let shared = &stage.engine.shared;
    let store = shared.get();
    assert_eq!(
        store.runs.iter().map(|r| &r.id).collect::<Vec<_>>(),
        [&first, &second]
    );
    assert_eq!(store.budget_view().unwrap().unwrap().left_usd, 0.);
    assert_eq!(store.together().used_usd, 40.);
    for id in [&first, &second] {
        assert!(
            shared
                .change(|s| extend(s, id, 10, 20., Some("one"), stage.fake.now()))
                .unwrap()
                .done
        );
        for chat in [None, Some("one")] {
            let err = shared
                .change(|s| extend(s, id, 10, 20.01, chat, stage.fake.now()))
                .unwrap_err();
            assert!(
                err.contains("$40.00") && err.contains("in use") && err.contains("Runpod page")
            );
        }
    }
    stage.budget(45.);
    assert_eq!(shared.get().budget_view().unwrap().unwrap().left_usd, 5.);
    assert!(shared.get().runs.iter().all(|r| !r.started_by_budget));
}

#[test]
fn agents_need_their_own_live_card_and_a_budget_for_this_account() {
    let stage = Stage::cards();
    let shared = &stage.engine.shared;
    let start = || stage.start("one", Some("one"), 50.0);
    assert!(stage.start("one", Some("two"), 50.0).is_err());
    assert!(stage.start("one", Some(""), 50.0).is_err());
    let refusal = start().unwrap();
    assert!(!refusal.started && refusal.run_id.is_none());
    assert!(refusal.why.unwrap().contains("No budget"));
    stage.budget(19.99);
    let why = start().unwrap().why.unwrap();
    assert!(why.contains("$20.00") && why.contains("$19.99"));
    stage.budget(20.0);
    shared
        .change(|s| {
            s.budget.as_mut().unwrap().account = "elsewhere".into();
            Ok(())
        })
        .unwrap();
    assert!(!start().unwrap().started);
    stage.budget(20.0);
    stage.fake.pass(1800);
    assert!(start().unwrap_err().contains("30 minutes"));
    assert!(stage.start("one", None, 50.0).is_err());
    assert!(shared.get().runs.is_empty());
    assert!(stage.fake.play().asked.is_empty());
}

#[test]
fn a_click_and_an_agent_both_check_the_key_price_balance_and_newest_card() {
    let stage = Stage::cards();
    let shared = &stage.engine.shared;
    stage.budget(20.0);
    for chat in [None, Some("one")] {
        assert!(stage
            .start("one", chat, 3.99)
            .unwrap_err()
            .contains("balance"));
        assert!(stage.start("one", chat, f64::NAN).is_err());
        stage.fake.play().gpu_price = 4.01;
        assert!(stage
            .start("one", chat, 50.0)
            .unwrap_err()
            .contains("went up"));
        stage.fake.play().gpu_price = 4.0;
        let mut store = shared.get();
        let quote = store.quotes[0].clone();
        let prices = stage.fake.prices(&quote).unwrap();
        store.has_key = false;
        assert!(start_run(
            &mut store,
            &quote,
            chat,
            &prices,
            50.0,
            stage.fake.now(),
            "test"
        )
        .is_err());
        store.has_key = true;
        store.quotes[0].id = "new".into();
        assert!(start_run(
            &mut store,
            &quote,
            chat,
            &prices,
            50.0,
            stage.fake.now(),
            "test"
        )
        .is_err());
    }
    assert_eq!(shared.get().quotes.len(), 2);
    let answer = stage.start("one", None, 50.0).unwrap();
    assert!(answer.started);
    let run = stage.run();
    assert_eq!(answer.run_id, Some(run.id));
    assert_eq!((run.agent_usd, run.budget_id), (0.0, None));
    assert_eq!(shared.get().quotes.len(), 1);
    assert_eq!(shared.get().quotes[0].id, "two");
    for chat in [None, Some("two")] {
        assert!(stage
            .start("two", chat, 50.0)
            .unwrap_err()
            .contains("already on"));
    }
}

#[test]
fn two_starts_at_the_exact_limit_leave_one_reservation_and_one_card() {
    let mut stage = Stage::cards();
    stage.budget(20.0);
    stage.fake.pass(1799);
    let shared = &stage.engine.shared;
    let cards = shared.get().quotes;
    let start = |card: &Quote| {
        let prices = stage.fake.prices(card).unwrap();
        shared.change(|s| {
            start_run(
                s,
                card,
                card.chat.as_deref(),
                &prices,
                4.0,
                stage.fake.now(),
                &crate::runpod::short_id(),
            )
        })
    };
    std::thread::scope(|scope| {
        let other = scope.spawn(|| start(&cards[0]));
        let answers = [start(&cards[1]), other.join().unwrap()];
        assert_eq!(
            answers
                .iter()
                .filter(|a| a.as_ref().is_ok_and(|r| r.started))
                .count(),
            1
        );
        assert!(answers
            .iter()
            .any(|a| a.as_ref().is_err_and(|e| e.contains("already on"))));
    });
    stage.relaunch();
    let store = stage.engine.shared.get();
    assert_eq!(store.quotes.len(), 1);
    assert_ne!(store.quotes[0].chat, stage.run().chat);
    assert_eq!(stage.run().agent_usd, 20.0);
    assert_eq!(
        stage.run().budget_id,
        store.budget.as_ref().map(|b| b.id.clone())
    );
    assert_eq!(store.budget_view().unwrap().unwrap().left_usd, 0.0);
    stage.fake.play().healthy = true;
    stage.until(Phase::Ready);
    want_stop(&stage);
    stage.until(Phase::Stopping);
    assert_eq!(
        stage
            .engine
            .shared
            .get()
            .budget_view()
            .unwrap()
            .unwrap()
            .used_usd,
        20.0
    );
    stage.until(Phase::Stopped);
    let view = stage.engine.shared.get().budget_view().unwrap().unwrap();
    assert!(view.used_usd >= stage.run().spent_usd && view.used_usd < stage.run().spent_usd + 0.01);
}

#[test]
fn only_storage_that_is_still_ours_can_be_started_without_a_click() {
    let stage = Stage::cards();
    stage.budget(20.0);
    let shared = &stage.engine.shared;
    let start = || stage.start("one", Some("one"), 50.0).unwrap();
    shared
        .change(|s| {
            let q = &mut s.quotes[0];
            q.setup.temporary = false;
            q.storage_month = 7.0;
            q.download_hour = 0.1;
            Ok(())
        })
        .unwrap();
    assert!(start().why.unwrap().contains("$7.00 a month"));
    shared
        .change(|s| {
            s.quotes[0].volume_id = Some("kept".into());
            Ok(())
        })
        .unwrap();
    assert!(!start().started);
    shared
        .change(|s| {
            s.volumes.push(OwnVolume {
                id: Some("kept".into()),
                name: "name".into(),
                size_gb: 100,
                gb_month: 0.07,
                account: "another".into(),
                asked_at: T0,
                made_for: String::new(),
                data_center: "DC".into(),
                models: vec![],
            });
            Ok(())
        })
        .unwrap();
    assert!(!start().started);
    shared
        .change(|s| {
            s.volumes[0].account = s.account.clone();
            Ok(())
        })
        .unwrap();
    assert!(start().started);
}

#[test]
fn only_the_budget_that_started_a_run_can_grant_time_alone() {
    let mut stage = Stage::cards();
    let chat = Some("one");
    stage.budget(20.10);
    assert!(stage.start("one", chat, 50.0).unwrap().started);
    stage.relaunch();
    let before = stage.run().end_by;
    assert!(stage.extend(10, 20.0, chat).unwrap().done);
    let refusal = stage.extend(15, 20.11, chat).unwrap();
    assert!(!refusal.done && refusal.why.unwrap().contains("$0.10 left"));
    assert_eq!(stage.run().end_by, before + 600);
    assert!(stage.extend(15, 20.10, chat).unwrap().done);
    assert_eq!(stage.run().agent_usd, 20.10);
    assert_eq!(stage.run().end_by, before + 1500);
    assert!(stage.engine.shared.get().asks.is_empty());
    assert!(stage.extend(10, 20.10, chat).unwrap().done);
    let old = stage.run().budget_id;
    stage.budget(1.0);
    assert_ne!(stage.run().budget_id, old);
    let view = stage.engine.shared.get().budget_view().unwrap().unwrap();
    assert_eq!((view.used_usd, view.left_usd), (20.10, 0.0));
    assert!(!stage.extend(10, 20.10, chat).unwrap().done);
    stage
        .engine
        .shared
        .change(|s| {
            s.clear_budget();
            Ok(())
        })
        .unwrap();
    assert!(stage.engine.shared.get().budget.is_none());
    assert!(!stage.extend(10, 20.11, chat).unwrap().done);
    assert_eq!(stage.run().limit_usd, 20.10);
    stage.budget(21.0);
    assert_eq!(
        stage
            .engine
            .shared
            .get()
            .budget_view()
            .unwrap()
            .unwrap()
            .left_usd,
        0.90
    );
    assert!(stage.extend(0, 21.0, chat).unwrap().done);
}

#[test]
fn agent_raises_on_a_clicked_run_never_buy_permission_for_time_alone() {
    let stage = Stage::cards();
    let chat = Some("two");
    stage.budget(2.0);
    stage.start("one", None, 50.0).unwrap();
    assert!(!stage.extend(1, 20.0, chat).unwrap().done);
    assert!(stage.extend(10, 21.0, chat).unwrap().done);
    assert_eq!(stage.run().agent_usd, 1.0);
    assert!(stage.run().budget_id.is_some());
    let ask = stage.extend(10, 21.0, chat).unwrap().ask_id.unwrap();
    stage
        .engine
        .shared
        .change(|s| answer_ask(s, &s.runs[0].id.clone(), &ask, true, stage.fake.now()))
        .unwrap();
    assert_eq!(stage.run().agent_usd, 1.0);
    let ask = stage.extend(0, 24.0, chat).unwrap().ask_id.unwrap();
    stage
        .engine
        .shared
        .change(|s| answer_ask(s, &s.runs[0].id.clone(), &ask, true, stage.fake.now()))
        .unwrap();
    assert_eq!(stage.run().agent_usd, 1.0);
    assert_eq!(stage.run().limit_usd, 24.0);
    assert!(stage.extend(0, 25.0, chat).unwrap().done);
    assert_eq!(stage.run().agent_usd, 2.0);
    stage
        .engine
        .shared
        .change(|s| {
            s.runs.first_mut().unwrap().budget_id = Some("different".into());
            Ok(())
        })
        .unwrap();
    assert!(!stage.extend(0, 26.0, chat).unwrap().done);
    assert_eq!(stage.run().limit_usd, 25.0);
}

#[test]
fn refused_extensions_are_errors_for_clicks_and_agents_without_asking() {
    let stage = Stage::cards();
    stage.start("one", None, 50.0).unwrap();
    let old = stage.run();
    assert!(stage.extend(1, 21.0, Some("")).is_err());
    for chat in [None, Some("one")] {
        for (minutes, limit) in [(0, 19.99), (1, 500.01), (1, f64::NAN), (1440, 20.0)] {
            assert!(stage.extend(minutes, limit, chat).is_err());
        }
        assert!(stage
            .engine
            .shared
            .change(|s| extend(s, "other", 1, 21.0, chat, T0))
            .is_err());
        for phase in [
            Phase::Stopping,
            Phase::Stopped,
            Phase::Failed,
            Phase::Queued,
        ] {
            let mut store = stage.engine.shared.get();
            store.runs.first_mut().unwrap().set_phase(phase, T0);
            assert!(extend(&mut store, &old.id, 1, 21.0, chat, T0).is_err());
        }
    }
    assert_eq!(stage.run(), old);
    want_stop(&stage);
    assert!(stage.extend(1, 21.0, Some("one")).is_err());
    assert!(stage.engine.shared.get().asks.is_empty());
}

#[test]
fn history_eviction_settles_the_oldest_run_in_the_same_save_as_the_stop() {
    let mut stage = Stage::cards();
    stage.budget(22.0);
    let shared = &stage.engine.shared;
    shared
        .change(|s| {
            let mut run = temporary_run();
            run.set_phase(Phase::Stopped, T0);
            for i in 0..store::PAST_RUNS {
                run.id = format!("old{i}");
                s.past.push(run.clone());
            }
            let oldest = s.past.last_mut().unwrap();
            oldest.budget_id = s.budget.as_ref().map(|b| b.id.clone());
            oldest.agent_usd = 1.0;
            oldest.spent_usd = 21.001;
            Ok(())
        })
        .unwrap();
    assert!(!stage.start("one", Some("one"), 50.0).unwrap().started);
    assert_eq!(shared.get().budget.unwrap().settled_usd, 0.0);
    shared
        .change(|s| {
            s.past.last_mut().unwrap().spent_usd = 21.0;
            Ok(())
        })
        .unwrap();
    assert!(stage.start("one", Some("one"), 50.0).unwrap().started);
    assert_eq!(shared.get().budget_view().unwrap().unwrap().left_usd, 0.0);
    want_stop(&stage);
    stage.until(Phase::Stopped);
    stage.relaunch();
    let store = stage.engine.shared.get();
    assert_eq!(store.past.len(), store::PAST_RUNS);
    assert_eq!(store.budget_view().unwrap().unwrap().left_usd, 20.0);
    assert_eq!(store.budget.unwrap().settled_usd, 2.0);
}

#[test]
fn a_sold_out_run_can_only_be_replaced_by_a_click() {
    let mut stage = Stage::cards();
    stage.budget(40.0);
    stage.fake.play().sold_out = true;
    stage.start("one", Some("one"), 50.0).unwrap();
    stage.until(Phase::NoStock);
    assert!(stage.start("two", Some("two"), 50.0).is_err());
    let old = stage.run();
    stage.start("two", None, 50.0).unwrap();
    let shared = &stage.engine.shared;
    assert_eq!(shared.get().past[0].phase, Phase::Stopped);
    assert!(shared.change(|s| Ok(told(s, &old.id))).unwrap());
    assert!(!shared.change(|s| Ok(told(s, &old.id))).unwrap());
    assert_eq!(stage.run().agent_usd, 0.0);
}

#[test]
fn no_start_or_approval_counts_if_its_reservation_cannot_be_saved() {
    let stage = Stage::cards();
    stage.budget(20.0);
    let shared = &stage.engine.shared;
    let before = shared.get();
    std::fs::remove_dir_all(&stage.dir).unwrap();
    std::fs::write(&stage.dir, "full").unwrap();
    assert!(stage.start("one", Some("one"), 50.0).is_err());
    assert_eq!(shared.get(), before);
    std::fs::remove_file(&stage.dir).unwrap();
    stage.start("one", Some("one"), 50.0).unwrap();
    let ask = stage.extend(10, 25.0, Some("one")).unwrap().ask_id.unwrap();
    let before = shared.get();
    std::fs::remove_dir_all(&stage.dir).unwrap();
    std::fs::write(&stage.dir, "full").unwrap();
    assert!(shared
        .change(|s| answer_ask(s, &s.runs[0].id.clone(), &ask, true, stage.fake.now()))
        .is_err());
    assert_eq!(shared.get(), before);
    std::fs::remove_file(&stage.dir).unwrap();
}

#[test]
fn tell_the_chat_about_a_failed_start_and_a_ready_it_missed() {
    let mut stage = Stage::cards();
    stage.budget(20.0);
    stage.start("one", Some("one"), 50.0).unwrap();
    stage.fake.play().refuse = true;
    stage.until(Phase::Failed);
    let shared = &stage.engine.shared;
    let id = stage.run().id;
    assert!(shared.change(|s| Ok(told(s, &id))).unwrap());
    assert!(!shared.change(|s| Ok(told(s, &id))).unwrap());
    stage.start("two", Some("two"), 50.0).unwrap();
    stage.fake.play().healthy = true;
    stage.until(Phase::Ready);
    want_stop(&stage);
    stage.until(Phase::Stopped);
    let id = stage.run().id;
    let shared = &stage.engine.shared;
    let end = stage.run().ended_at.unwrap();
    assert!(to_tell(&mut shared.get(), &id, end + 86_400).is_none());
    assert!(to_tell(&mut shared.get(), &id, end).is_some());
    assert!(shared.change(|s| Ok(told(s, &id))).unwrap());
    assert!(!shared.change(|s| Ok(told(s, &id))).unwrap());
    assert!(to_tell(&mut shared.get(), &id, end).is_none());
}

#[test]
fn steps_follow_a_kept_run_from_storage_to_turning_off() {
    let mut stage = Stage::new(a_run(true));
    stage.fake.pass(2);
    stage.until(Phase::Downloading);
    stage.fake.play().status = serde_json::json!({"state":"done"});
    stage.until(Phase::WaitingGpu);
    stage.fake.play().status = serde_json::json!({"state":"loading"});
    stage.fake.play().healthy = true;
    stage.until(Phase::Ready);
    want_stop(&stage);
    stage.until(Phase::Stopped);
    stage.relaunch();
    assert_eq!(
        serde_json::to_value(stage.run()).unwrap()["steps"],
        serde_json::json!([
            {"step":"storage","at":T0},
            {"step":"downloading","at":T0+2},
            {"step":"waitingGpu","at":T0+7},
            {"step":"starting","at":T0+12},
            {"step":"loading","at":T0+17},
            {"step":"ready","at":T0+22},
            {"step":"stopping","at":T0+27}
        ])
    );
}

#[test]
fn a_temporary_download_is_one_step_even_if_the_link_came_first() {
    for linked in [true, false] {
        let mut stage = Stage::new(temporary_run());
        stage.until(if linked {
            Phase::Loading
        } else {
            Phase::Starting
        });
        stage.fake.play().status = serde_json::json!({"state":"downloading","done":4,"total":10});
        let download = stage.fake.now();
        stage.step();
        stage.fake.pass(20);
        stage.step();
        assert_eq!(stage.fake.play().log_reads, 0);
        stage.relaunch();
        let began = download + 25;
        stage.fake.pass(10);
        stage.fake.play().status = serde_json::json!({"state":"loading","at":began});
        stage.step();
        stage.fake.pass(20);
        stage.fake.play().healthy = true;
        stage.until(Phase::Ready);
        want_stop(&stage);
        stage.until(Phase::Stopped);
        assert_eq!(
            serde_json::to_value(stage.run()).unwrap()["steps"],
            serde_json::json!([
                {"step":"storage","at":T0},
                {"step":"waitingGpu","at":T0},
                {"step":"starting","at":T0+5},
                {"step":"downloading","at":download},
                {"step":"loading","at":began},
                {"step":"ready","at":download+50},
                {"step":"stopping","at":download+55}
            ])
        );
    }
}

#[test]
fn loading_reads_the_log_sparingly_and_never_goes_backwards() {
    let mut stage = Stage::new(a_run(false));
    stage.until(Phase::Loading);
    stage.fake.play().log = "Loading safetensors checkpoint shards: 63% Completed".into();
    stage.step();
    assert_eq!(stage.run().loaded, Some(0.63));
    assert!(!stage.run().warming);
    let saved = store::read(&stage.engine.shared.path).unwrap();
    assert_eq!(saved.runs[0].loaded, None);
    stage.fake.pass(14);
    stage.step();
    assert_eq!(stage.fake.play().log_reads, 1);
    stage.fake.pass(1);
    stage.fake.play().log = "Loading safetensors checkpoint shards: 10% Completed".into();
    stage.step();
    assert_eq!(stage.fake.play().log_reads, 2);
    assert_eq!(stage.run().loaded, Some(0.63));
    stage.fake.pass(15);
    stage.fake.play().log = "Loading weights took 2.5 seconds".into();
    stage.step();
    assert_eq!(stage.run().loaded, Some(1.0));
    assert!(stage.run().warming);
    stage.fake.pass(15);
    stage.fake.play().healthy = true;
    stage.step();
    assert_eq!(stage.run().phase, Phase::Ready);
    assert_eq!(stage.run().loaded, None);
    assert!(!stage.run().warming);
    assert_eq!(stage.fake.play().log_reads, 3);
}

#[test]
fn a_late_log_cannot_put_load_progress_back_after_a_stop() {
    let mut stage = Stage::new(a_run(false));
    stage.until(Phase::Loading);
    stage.fake.play().log = "Loading weights took 8 seconds".into();
    stage.fake.play().delay_log = true;
    stage.step();
    let finish = stage.fake.play().delayed_log.take().unwrap();
    want_stop(&stage);
    stage.step();
    finish();
    let run = stage.run();
    assert_eq!(run.phase, Phase::Stopping);
    assert_eq!(run.loaded, None);
    assert!(!run.warming);
}

#[test]
fn a_refused_log_changes_nothing_and_does_not_hold_up_the_model() {
    let mut stage = Stage::new(a_run(false));
    stage.until(Phase::Loading);
    stage.fake.play().log = "Loading safetensors checkpoint shards: 42% Completed".into();
    stage.step();
    stage.fake.pass(15);
    stage.fake.play().log_fails = true;
    stage.step();
    assert_eq!(stage.fake.play().log_reads, 2);
    assert_eq!(stage.engine.problem, None);
    assert!(!stage.engine.refused());
    assert_eq!(stage.run().phase, Phase::Loading);
    assert_eq!(stage.run().loaded, Some(0.42));
    stage.step();
    assert_eq!(stage.fake.play().log_reads, 2);
    stage.fake.play().healthy = true;
    stage.step();
    assert_eq!(stage.run().phase, Phase::Ready);
}

#[test]
fn a_picture_run_uses_the_same_budget_and_never_sends_a_model_secret() {
    let mut stage = Stage::cards();
    stage.budget(1.50);
    stage
        .engine
        .shared
        .change(|s| {
            let card = &mut s.quotes[0];
            card.setup = crate::runpod::pictures::first_setup();
            card.model_bytes = crate::runpod::pictures::model(&card.setup)?.facts().bytes;
            card.limit_usd = card.setup.limit_usd;
            Ok(())
        })
        .unwrap();
    assert!(stage.start("one", Some("one"), 20.0).unwrap().started);
    assert_eq!(stage.run().agent_usd, 1.50);
    assert_eq!(
        stage
            .engine
            .shared
            .get()
            .budget_view()
            .unwrap()
            .unwrap()
            .left_usd,
        0.0
    );
    stage.until(Phase::Loading);
    stage.fake.play().log = "Loading weights took 2 seconds".into();
    stage.step();
    {
        let play = stage.fake.play();
        assert_eq!(play.log_reads, 0);
        let spec = &play.asked[0];
        assert_eq!(spec.image, pod::COMFY_IMAGE);
        assert_eq!(spec.args, pod::comfy_command());
        assert_eq!(spec.disk_gb, 42);
        assert_eq!(spec.ports, ["22/tcp"]);
        assert!(spec.stop_at.is_some() && spec.volume.is_none());
        let env = &crate::runpod::api::new_pod_body(spec).unwrap()["env"];
        assert!(env.get("VLLM_API_KEY").is_none() && env.get("RUNPOD_API_KEY").is_none());
        assert!(env.get("CL_ARGS").is_none());
        assert_eq!(env["CL_FETCH"], "1");
        let files: Vec<String> = serde_json::from_str(env["CL_FILES"].as_str().unwrap()).unwrap();
        assert_eq!(files.len(), 3);
        assert!(files.iter().all(|f| f.starts_with("split_files/")));
    }
    stage.fake.play().healthy = true;
    stage.until(Phase::Ready);
    let mut reading = Metrics {
        known: true,
        ..Metrics::default()
    };
    stage.fake.play().pictures = Some(reading.clone());
    stage.step();
    for (running, waiting, newest) in [
        (1., 0., None),
        (0., 2., None),
        (0., 0., Some("a")),
        (0., 0., Some("b")),
    ] {
        stage.fake.pass(130);
        reading.running = running;
        reading.waiting = waiting;
        reading.newest = newest.map(String::from);
        stage.fake.play().pictures = Some(reading.clone());
        stage.step();
        let run = stage.run();
        assert_eq!(run.last_active, stage.fake.now());
        assert_eq!(run.live.tokens_per_second, 0.0);
        assert_eq!(
            (run.live.running, run.live.waiting),
            (running as u32, waiting as u32)
        );
    }
    let last = stage.run().last_active;
    stage.fake.pass(30);
    stage.step();
    assert_eq!(stage.run().last_active, last);
    stage.fake.pass(570);
    stage.until(Phase::Stopped);
    assert_eq!(stage.run().stop_reason, Some(StopReason::Quiet));
}

#[test]
fn a_kept_picture_model_downloads_only_the_selected_files_on_the_cpu() {
    let mut run = a_run(true);
    run.quote.setup = crate::runpod::pictures::first_setup();
    run.quote.setup.temporary = false;
    let mut stage = Stage::new(run);
    stage.until(Phase::Downloading);
    stage.fake.play().status = serde_json::json!({"state":"done"});
    stage.until(Phase::Loading);
    let play = stage.fake.play();
    let [cpu, gpu] = play.asked.as_slice() else {
        panic!("expected two pods")
    };
    assert_eq!(cpu.image, pod::DOWNLOAD_IMAGE);
    assert!(cpu
        .env
        .iter()
        .any(|(key, value)| key == "CL_FILES" && value.contains("qwen_3_4b")));
    assert_eq!(cpu.volume, gpu.volume);
    assert!(gpu.volume.is_some());
    assert_eq!(gpu.image, pod::COMFY_IMAGE);
    assert_eq!(gpu.disk_gb, pod::COMFY_DISK_GB);
    assert!(!gpu
        .env
        .iter()
        .any(|(key, _)| matches!(key.as_str(), "CL_FETCH" | "VLLM_API_KEY")));
}

#[test]
fn a_temporary_run_only_asks_for_a_gpu_with_its_own_disk() {
    let mut stage = Stage::new(temporary_run());
    stage.step();
    assert_eq!(stage.run().phase, Phase::WaitingGpu);
    stage.until(Phase::Loading);
    stage.fake.play().status =
        serde_json::json!({"state":"downloading", "done":34, "total":100, "selfStop":true});
    stage.step();
    assert_eq!(stage.run().progress, Some(0.34));
    assert!(stage.engine.shared.get().self_stop_proven);
    stage.fake.play().status = serde_json::json!({"state":"loading"});
    stage.step();
    assert_eq!(stage.run().progress, None);
    stage.fake.play().healthy = true;
    stage.until(Phase::Ready);
    stage.fake.pass(15 * 60);
    stage.until(Phase::Stopped);
    assert_eq!(stage.run().stop_reason, Some(StopReason::Quiet));
    assert!(stage.engine.shared.get().volumes.is_empty());
    let play = stage.fake.play();
    assert_eq!(
        (play.volume_reads, play.volumes.len(), play.running()),
        (0, 0, 0)
    );
    assert_eq!(play.asked.len(), 1);
    let pod = &play.asked[0];
    assert!(matches!(pod.compute, Compute::Gpu { .. }));
    let body = crate::runpod::api::new_pod_body(pod).unwrap();
    assert!(body.get("dataCenterIds").is_none());
    assert!(body.get("mounts").is_none());
    assert_eq!(body["disk"], 145);
    assert_eq!(body["env"]["CL_FETCH"], "1");
    assert_eq!(body["env"]["CL_MODEL"], "org/model");
    assert_eq!(body["env"]["CL_REVISION"], "a".repeat(40));
}

#[test]
fn a_fifty_minute_download_leaves_the_whole_load_time_even_after_a_restart() {
    let mut stage = Stage::new(temporary_run());
    stage.until(Phase::Loading);
    let first_lease = stage.run().off_at.unwrap();
    for minute in 0..50 {
        stage.fake.play().status =
            serde_json::json!({"state":"downloading", "done":minute, "total":50});
        stage.step();
        assert_eq!(stage.run().progress, Some(f64::from(minute) / 50.0));
        stage.fake.pass(60);
    }
    assert!(stage.run().off_at.unwrap() > first_lease);
    stage.relaunch();
    assert!(stage.run().progress.is_some());
    // A missed reading is not the end of the download.
    stage.fake.play().exec_down = true;
    stage.step();
    assert!(stage.run().progress.is_some());
    stage.fake.play().exec_down = false;
    stage.fake.play().status = serde_json::json!({"state":"loading"});
    let load = stage.fake.now();
    stage.step();
    stage.relaunch();
    assert_eq!(stage.run().since, load);
    assert_eq!(stage.run().progress, None);
    for _ in 0..9 {
        stage.fake.pass(5 * 60);
        stage.step();
        assert_eq!(stage.run().phase, Phase::Loading);
    }
    stage.fake.pass(1);
    stage.until(Phase::Failed);
    assert!(stage.run().note.unwrap().contains("45 minutes"));
    assert_eq!(stage.fake.play().asked.len(), 1);
}

#[test]
fn loading_done_while_the_app_was_away_counts_towards_the_load_time() {
    // Away with the download running, or with the pod still starting.
    for downloading in [true, false] {
        let mut stage = Stage::new(temporary_run());
        if downloading {
            stage.until(Phase::Loading);
            stage.fake.play().status =
                serde_json::json!({"state":"downloading","done":1,"total":2});
            stage.step();
        } else {
            stage.until(Phase::Starting);
        }
        stage.fake.pass(2 * 60);
        let began = stage.fake.now();
        stage.fake.play().status = serde_json::json!({"state":"loading","at":began});
        stage.fake.pass(6 * 60);
        stage.relaunch();
        stage.fake.play().exec_down = true;
        stage.step();
        stage.fake.play().exec_down = false;
        stage.until(Phase::Loading);
        stage.step();
        assert_eq!(stage.run().phase, Phase::Loading);
        assert_eq!(stage.run().since, began);
        assert_eq!(
            stage.run().steps.last(),
            Some(&StepAt {
                step: RunStep::Loading,
                at: began
            })
        );
        assert_eq!(stage.run().progress, None);
    }
    // The link came up while the download's status was missed, and the Mac slept until loading.
    let mut stage = Stage::new(temporary_run());
    stage.until(Phase::Loading);
    stage.fake.pass(4 * 60);
    let began = stage.fake.now();
    stage.fake.play().status = serde_json::json!({"state":"loading","at":began});
    stage.fake.pass(60);
    stage.step();
    assert_eq!(stage.run().since, began);
    // A pod whose clock is off can't stretch or cut the time.
    for (at, since) in [(50, 100), (150, 150), (900, 200)] {
        let status = serde_json::json!({"state":"loading","at":at});
        assert_eq!(load_began(&status, 100, 200), Some(since));
    }
}

#[test]
fn the_gpu_can_be_loading_before_we_hear_that_it_started() {
    let mut stage = Stage::new(a_run(false));
    stage.until(Phase::WaitingGpu);
    stage.fake.play().lose_answer = true;
    stage.step();
    stage.fake.pass(60);
    stage.fake.play().status = serde_json::json!({"state":"loading","at":T0+30});
    stage.until(Phase::Loading);
    stage.step();
    let run = stage.run();
    assert_eq!(run.since, T0 + 30);
    assert_eq!(run.steps.last().unwrap().at, run.since);
    assert!(run.steps.windows(2).all(|s| s[0].at <= s[1].at));
}

#[test]
fn a_restart_after_the_load_time_asks_the_model_before_giving_up() {
    for answers in [true, false] {
        let mut stage = Stage::new(temporary_run());
        stage.until(Phase::Loading);
        for _ in 0..9 {
            stage.step();
            stage.fake.pass(290);
        }
        stage.relaunch();
        stage.fake.pass(4 * 60);
        // The first try gets no answer from the pod at all.
        stage.fake.play().exec_down = true;
        stage.step();
        assert_eq!(stage.run().phase, Phase::Loading);
        stage.fake.pass(8);
        // Then a link that looks alive and carries nothing.
        stage.fake.play().exec_down = false;
        stage.step();
        assert_eq!(stage.run().phase, Phase::Loading);
        assert!(!stage.fake.play().linked);
        if answers {
            stage.fake.play().healthy = true;
            stage.step();
            assert_eq!(stage.run().phase, Phase::Ready);
        } else {
            stage.fake.pass(2 * 60);
            stage.until(Phase::Failed);
            assert_eq!(stage.fake.play().running(), 0);
        }
    }
}

#[test]
fn a_healthy_model_answers_even_if_the_last_download_status_is_lost() {
    let mut stage = Stage::new(temporary_run());
    stage.fake.play().status = serde_json::json!({"state":"downloading","done":0,"total":0});
    stage.until(Phase::Loading);
    stage.step();
    assert_eq!(stage.run().progress, Some(0.0));
    stage.fake.play().exec_down = true;
    stage.fake.play().healthy = true;
    stage.fake.pass(10);
    stage.step();
    assert_eq!(stage.run().phase, Phase::Ready);
    assert_eq!(stage.run().progress, None);
    let run = stage.run();
    let loading = run.steps[run.steps.len() - 2];
    assert_eq!(loading.step, RunStep::Loading);
    assert_eq!(Some(loading.at), run.ready_at);
}

#[test]
fn a_download_that_stalls_on_either_pod_turns_it_off() {
    for run in [temporary_run(), a_run(true)] {
        let phase = if run.quote.setup.temporary {
            Phase::Loading
        } else {
            Phase::Downloading
        };
        let mut stage = Stage::new(run);
        stage.until(phase);
        stage.fake.play().status = serde_json::json!({"state":"downloading","done":4,"total":10});
        stage.step();
        for _ in 0..3 {
            stage.fake.pass(5 * 60);
            stage.step();
        }
        assert_eq!(stage.run().phase, phase);
        stage.fake.pass(1);
        stage.until(Phase::Failed);
        assert_eq!(
            stage.run().note.as_deref(),
            Some("The download made no progress for 15 minutes")
        );
        assert_eq!(stage.fake.play().running(), 0);
    }
}

#[test]
fn a_temporary_download_failure_keeps_its_reason_even_before_ssh() {
    for phase in [Phase::Starting, Phase::Loading] {
        let mut stage = Stage::new(temporary_run());
        stage.until(phase);
        stage.fake.play().status =
            serde_json::json!({"state":"failed","reason":"A file is missing"});
        stage.until(Phase::Failed);
        assert_eq!(stage.run().note.as_deref(), Some("A file is missing"));
        assert_eq!(stage.fake.play().running(), 0);
    }
}

#[test]
fn stop_time_and_spending_limit_apply_during_and_after_a_temporary_download() {
    for ready in [false, true] {
        for reason in [StopReason::User, StopReason::Time, StopReason::Limit] {
            let mut run = temporary_run();
            if reason == StopReason::Limit {
                run.limit_usd = 1.0;
            } else if reason == StopReason::Time {
                run.end_by = T0 + 15 * 60;
            }
            let mut stage = Stage::new(run);
            stage.until(Phase::Loading);
            stage.fake.play().status =
                serde_json::json!({"state":"downloading","done":1,"total":3});
            stage.step();
            if ready {
                stage.fake.play().status = serde_json::json!({"state":"loading"});
                stage.fake.play().healthy = true;
                stage.until(Phase::Ready);
            }
            if reason == StopReason::User {
                want_stop(&stage);
            } else {
                let at = stage.run().off_at.unwrap();
                stage.fake.pass(at - stage.fake.now());
            }
            stage.until(Phase::Stopped);
            assert_eq!(stage.run().stop_reason, Some(reason));
            assert!(stage.run().spent_usd <= stage.run().limit_usd);
            assert_eq!(stage.fake.play().running(), 0);
        }
    }
}

#[test]
fn a_temporary_gpu_can_be_retried_or_queued_without_storage() {
    let mut stage = Stage::new(temporary_run());
    stage.fake.play().sold_out = true;
    stage.until(Phase::NoStock);
    assert!(stage.run().pods.is_empty());
    stage
        .engine
        .shared
        .change(|store| {
            store
                .runs
                .first_mut()
                .unwrap()
                .set_phase(Phase::WaitingGpu, stage.fake.now());
            Ok(())
        })
        .unwrap();
    stage.fake.play().sold_out = false;
    stage.fake.play().lose_answer = true;
    stage.step();
    stage.relaunch();
    stage.until(Phase::Loading);
    assert_eq!(stage.fake.play().asked.len(), 2);
    assert_eq!(stage.fake.play().running(), 1);
    assert_eq!(
        serde_json::to_value(stage.run()).unwrap()["steps"],
        serde_json::json!([
            {"step":"storage","at":T0},
            {"step":"waitingGpu","at":T0},
            {"step":"starting","at":T0+10},
            {"step":"loading","at":T0+15}
        ])
    );

    let mut stage = Stage::new(temporary_run());
    queue_up(&mut stage);
    stage.relaunch();
    stage.fake.pass(20);
    deliver(&stage);
    stage.step();
    assert_eq!(stage.run().phase, Phase::Starting);
    assert_eq!(
        serde_json::to_value(stage.run()).unwrap()["steps"],
        serde_json::json!([
            {"step":"storage","at":T0},
            {"step":"waitingGpu","at":T0},
            {"step":"queued","at":T0+10},
            {"step":"starting","at":T0+30}
        ])
    );
    let play = stage.fake.play();
    assert!(play.pods[0].view.stop_at.is_some());
    let queued = play.asked.last().unwrap();
    assert!(queued.volume.is_none() && queued.data_center.is_empty());
    assert_eq!(queued.disk_gb, 145);
    assert!(queued.env.iter().any(|(key, _)| key == "CL_GUARD"));
    assert!(queued.env.iter().any(|(key, _)| key == "CL_FETCH"));
}

#[test]
fn downloads_on_a_cpu_pod_then_serves_and_stops_when_quiet() {
    let mut stage = Stage::new(a_run(true));
    stage.until(Phase::Downloading);
    stage.step();
    stage.fake.play().status =
        serde_json::json!({"state": "done", "done": 9, "total": 9, "selfStop": true});
    stage.until(Phase::WaitingGpu);
    {
        let mut play = stage.fake.play();
        assert_eq!(
            play.running(),
            0,
            "the download pod is off before the GPU starts"
        );
        assert!(matches!(play.asked[0].compute, Compute::Cpu { .. }));
        play.status = serde_json::json!({"state": "loading"});
        play.healthy = true;
        play.metrics = metrics(0, 0);
    }
    stage.until(Phase::Ready);
    let store = stage.engine.shared.get();
    assert!(store.self_stop_proven);
    assert_eq!(store.volumes[0].models.len(), 1);
    {
        let play = stage.fake.play();
        let gpu = &play.asked[1];
        assert_eq!(gpu.disk_gb, pod::SERVE_DISK_GB);
        assert!(gpu.volume.is_some());
        assert!(!gpu
            .env
            .iter()
            .any(|(name, _)| matches!(name.as_str(), "CL_FETCH" | "CL_MODEL" | "CL_REVISION")));
    }
    // In use for half an hour: it stays on.
    for round in 1..=120 {
        stage.fake.play().metrics = metrics(1, round * 100);
        stage.fake.pass(15);
        stage.step();
    }
    assert_eq!(stage.run().phase, Phase::Ready);
    assert!(stage.run().live.tokens_per_second > 0.0);
    // Then nobody uses it.
    stage.fake.play().metrics = metrics(0, 12_000);
    for _ in 0..70 {
        stage.fake.pass(15);
        stage.step();
    }
    let run = stage.run();
    assert_eq!(run.phase, Phase::Stopped);
    assert_eq!(run.stop_reason, Some(StopReason::Quiet));
    let play = stage.fake.play();
    assert_eq!(play.running(), 0);
    assert_eq!(
        (play.volumes.len(), play.deleted_volumes),
        (1, 0),
        "storage stays"
    );
}

#[test]
fn loading_is_not_idle() {
    let mut stage = Stage::new(a_run(false));
    stage.until(Phase::Loading);
    for _ in 0..200 {
        stage.fake.pass(8);
        stage.step();
    }
    assert_eq!(stage.run().phase, Phase::Loading);
    assert_eq!(stage.fake.play().running(), 1);
}

#[test]
fn sold_out_waits_for_the_user_and_costs_nothing() {
    let mut stage = Stage::new(a_run(false));
    stage.fake.play().sold_out = true;
    stage.until(Phase::NoStock);
    for _ in 0..5 {
        stage.fake.pass(60);
        stage.step();
    }
    assert_eq!(stage.run().phase, Phase::NoStock);
    assert!(stage.run().pods.is_empty());
    assert_eq!(stage.fake.play().asked.len(), 1, "no retry without a click");
}

fn queue_up(stage: &mut Stage) -> String {
    stage.fake.play().sold_out = true;
    stage.until(Phase::NoStock);
    let now = stage.fake.now();
    stage
        .engine
        .shared
        .change(|store| {
            let run = store.runs.first_mut().unwrap();
            run.set_phase(Phase::Queued, now);
            run.queued_name = Some("clupiler-mac1-run1-gpu-1-q1".into());
            run.end_by = now + QUEUE_WAIT;
            Ok(())
        })
        .unwrap();
    stage.step();
    stage.run().queued_id.expect("in the queue")
}

/// The queue gives its GPU.
fn deliver(stage: &Stage) {
    let mut play = stage.fake.play();
    let made = play.now;
    play.pods.push(FakePod {
        view: PodView {
            id: "late".into(),
            name: "clupiler-mac1-run1-gpu-1-q1".into(),
            status: "RUNNING".into(),
            cost_hour: 4.0,
            started_at: Some(made),
            stop_at: None,
            ssh: None,
            gpu_use: vec![],
            gpu_memory: vec![],
            restarts: 0,
            last_exit: None,
        },
        made,
        gpu: true,
    });
    for place in play.queue.values_mut() {
        place.status = "DEPLOYED".into();
        place.pod_id = Some("late".into());
    }
}

#[test]
fn a_queued_pod_keeps_one_end_time_from_its_real_start() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    deliver(&stage);
    let made = stage.fake.now();
    // Found late, and its first stop time can't be set yet.
    stage.fake.pass(600);
    stage.tick();
    assert_eq!(stage.run().end_by, made + 120 * 60);
    for _ in 0..10 {
        stage.fake.pass(30);
        stage.step();
    }
    assert_eq!(stage.run().end_by, made + 120 * 60);
    assert_eq!(stage.run().pods[0].asked_at, made);
}

#[test]
fn a_gpu_from_the_queue_that_vanished_is_not_followed_by_another() {
    vanished(false);
}

#[test]
fn a_place_in_the_queue_that_vanished_is_not_followed_by_another() {
    vanished(true);
}

fn vanished(place_too: bool) {
    let mut stage = Stage::cards();
    stage.budget(40.0);
    stage.start("one", Some("one"), 50.0).unwrap();
    queue_up(&mut stage);
    let granted = stage.run().agent_usd;
    deliver(&stage);
    stage.fake.play().pods.clear();
    if place_too {
        stage.fake.play().queue.clear();
    }
    let asked = stage.fake.play().asked.len();
    stage.until(Phase::Failed);
    assert_eq!(stage.fake.play().asked.len(), asked);
    // It may have run while no one looked, so its part of the budget stays used.
    stage.fake.pass(2 * UNANSWERED);
    stage.tick();
    let store = stage.engine.shared.get();
    assert!(store.loose.is_empty());
    assert_eq!(
        store.budget_view().unwrap().unwrap().left_usd,
        40.0 - granted
    );
}

#[test]
fn a_queue_call_without_an_answer_is_never_sent_again() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    forget_place(&stage);
    stage.fake.play().queue.clear();
    let asked = stage.fake.play().asked.len();
    for _ in 0..40 {
        stage.fake.pass(30);
        stage.step();
    }
    assert_eq!(stage.fake.play().asked.len(), asked);
    assert_eq!(stage.run().phase, Phase::Queued);
    assert!(stage.run().note.unwrap().contains("has not said"));
    // Turned off, and then the pod comes after all.
    want_stop(&stage);
    stage.until(Phase::Stopped);
    deliver(&stage);
    stage.fake.pass(61);
    assert_eq!(stage.tick(), Some(60));
    assert_eq!(stage.fake.play().running(), 0);
    let run = stage.run();
    assert_eq!(run.pods.last().unwrap().id.as_deref(), Some("late"));
    assert!(run.spent_usd > 0.0);
    assert!(stage.engine.unknown().unwrap().is_empty());
    // Nothing is looked for after the place has run out.
    stage.fake.pass(QUEUE_WAIT + UNANSWERED);
    stage.tick();
    assert!(stage.tick().is_none());
}

#[test]
fn a_pod_that_comes_while_stopping_still_counts_as_spent() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    deliver(&stage);
    stage.fake.pass(360);
    want_stop(&stage);
    stage.tick();
    stage.until(Phase::Stopped);
    let run = stage.run();
    assert_eq!(stage.fake.play().running(), 0);
    assert_eq!(run.pods.len(), 1);
    assert!(run.spent_usd > 0.4, "{}", run.spent_usd);
}

#[test]
fn a_pod_from_the_queue_gets_a_stop_time_at_once() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    deliver(&stage);
    // The check in `step` fails if the pod is still without a stop time here.
    stage.step();
    assert_eq!(stage.run().phase, Phase::Starting);
    assert_eq!(stage.run().pods.len(), 1);
}

fn want_stop(stage: &Stage) {
    stage
        .engine
        .shared
        .change(|store| {
            store.runs.first_mut().unwrap().stop_wanted = Some(StopReason::User);
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_request_last_seen_in_another_window_cannot_be_approved_twice() {
    let mut stage = Stage::ready();
    let shared = &stage.engine.shared;
    let now = stage.fake.now().max(crate::runpod::unix_now());
    let before = stage.run();
    let ask = |chat: &str| {
        let answer = shared
            .change(|s| extend(s, "run1", 20, 25.0, Some(chat), now))
            .unwrap();
        assert!(!answer.done);
        assert!(answer.why.unwrap().contains("No budget"));
        answer.ask_id.unwrap()
    };
    let first = ask("one");
    let second = ask("two");
    assert_eq!(stage.run(), before);
    let asks = shared.get().asks;
    assert_eq!(asks.len(), 1);
    assert_eq!(asks[0].chat, "two");
    assert_eq!(asks[0].expires_at, now + 1800);
    let answer = |id: &str, yes, at| shared.change(|s| answer_ask(s, "run1", id, yes, at));
    assert!(answer(&first, true, now).is_err());
    assert!(answer(&second, true, now + 1800).is_err());
    answer(&second, false, now).unwrap();
    assert!(shared.get().asks.is_empty());
    assert_eq!(stage.run(), before);
    let third = ask("one");
    answer(&third, true, now + 1799).unwrap();
    assert!(answer(&third, true, now + 1799).is_err());
    assert!(shared.get().asks.is_empty());
    assert_eq!(stage.run().limit_usd, 25.0);
    assert_eq!(stage.run().end_by, before.end_by + 1200);
    assert_eq!(stage.run().agent_usd, 0.0);
    let stale = ask("one");
    shared
        .change(|s| extend(s, "run1", 0, 26.0, None, now))
        .unwrap();
    assert!(answer(&stale, true, now).is_err());
    want_stop(&stage);
    stage.until(Phase::Stopped);
    stage.relaunch();
    assert!(stage.engine.shared.get().asks.is_empty());
    assert!(stage
        .engine
        .shared
        .change(|s| answer_ask(s, "run1", &stale, true, now))
        .is_err());
}

#[test]
fn a_window_that_closed_before_telling_leaves_it_to_another() {
    let mut telling = std::collections::HashMap::new();
    assert!(claim_telling(&mut telling, "run1", "main", 0));
    assert!(claim_telling(&mut telling, "run1", "main", 1));
    assert!(claim_telling(&mut telling, "run2", "two", 1));
    assert!(!claim_telling(&mut telling, "run1", "two", 60));
    assert!(claim_telling(&mut telling, "run1", "two", 61));
    assert!(!claim_telling(&mut telling, "run1", "main", 62));
}

#[test]
fn a_pod_that_never_answered_keeps_its_part_of_the_budget() {
    let mut stage = Stage::cards();
    stage.budget(40.0);
    stage.start("one", Some("one"), 50.0).unwrap();
    let left = |over: bool, loose: bool| {
        stage
            .engine
            .shared
            .change(|s| {
                if over && !s.runs.is_empty() {
                    let mut run = s.runs.remove(0);
                    run.phase = Phase::Stopped;
                    s.archive(run)?;
                }
                s.loose = vec![];
                if loose {
                    s.loose.push(Loose {
                        name: "pod".into(),
                        run: s.past[0].id.clone(),
                        account: s.account.clone(),
                        until: T0,
                        nothing: false,
                        ..Loose::default()
                    });
                }
                Ok(s.budget_view()?.unwrap().left_usd)
            })
            .unwrap()
    };
    let granted = stage.run().limit_usd;
    assert_eq!(left(false, false), 40.0 - granted);
    assert_eq!(left(true, true), 40.0 - granted);
    assert_eq!(left(true, false), 40.0);
    // Nothing ever showed up, but it may have run while no one looked.
    assert_eq!(left(true, true), 40.0 - granted);
    let passed = T0 - stage.fake.now() + 61;
    stage.fake.pass(passed);
    stage.tick();
    let store = stage.engine.shared.get();
    assert!(store.loose.is_empty());
    assert_eq!(
        store.budget_view().unwrap().unwrap().left_usd,
        40.0 - granted
    );
}

#[test]
fn only_one_window_can_tell_a_chat_even_after_relaunch_and_failure() {
    let mut run = a_run(false);
    run.chat = Some("chat".into());
    let mut stage = Stage::new(run);
    let claim = |shared: &Shared| shared.change(|s| Ok(told(s, "run1"))).unwrap();
    assert!(to_tell(&mut stage.engine.shared.get(), "run1", T0).is_none());
    stage.fake.play().healthy = true;
    stage.until(Phase::Ready);
    let shared = &stage.engine.shared;
    std::thread::scope(|scope| {
        let other = scope.spawn(|| claim(shared));
        assert_ne!(claim(shared), other.join().unwrap());
    });
    stage.relaunch();
    assert!(stage.run().told);
    stage.fake.play().healthy = false;
    stage.fake.play().status = serde_json::json!({"state":"failed"});
    stage.until(Phase::Failed);
    assert!(!claim(&stage.engine.shared));
    assert!(!claim(&Stage::ready().engine.shared));
}

#[test]
fn a_lost_queue_answer_never_leaves_a_second_place() {
    let mut stage = Stage::new(a_run(false));
    let id = queue_up(&mut stage);
    {
        let mut play = stage.fake.play();
        let mut twin = play.queue[&id].clone();
        twin.id = "twin".into();
        play.queue.insert("twin".into(), twin);
    }
    want_stop(&stage);
    stage.until(Phase::Stopped);
    assert!(!stage
        .fake
        .play()
        .queue
        .values()
        .any(|q| q.status == "QUEUED"));
}

/// As if the answer to the queue call was lost.
fn forget_place(stage: &Stage) {
    stage
        .engine
        .shared
        .change(|store| {
            store.runs.first_mut().unwrap().queued_id = None;
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_place_without_an_answer_is_found_by_its_name() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    let asked = stage.fake.play().asked.len();
    forget_place(&stage);
    let places = std::mem::take(&mut stage.fake.play().queue);
    stage.fake.pass(30);
    stage.step();
    assert_eq!(stage.fake.play().asked.len(), asked);
    stage.fake.play().queue = places;
    stage.step();
    assert!(stage.run().queued_id.is_some());
    assert_eq!(stage.fake.play().asked.len(), asked);
}

#[test]
fn stop_while_queued_leaves_the_queue() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    stage
        .engine
        .shared
        .change(|store| {
            store.runs.first_mut().unwrap().stop_wanted = Some(StopReason::User);
            Ok(())
        })
        .unwrap();
    stage.until(Phase::Stopped);
    assert!(!stage
        .fake
        .play()
        .queue
        .values()
        .any(|q| q.status == "QUEUED"));
}

#[test]
fn a_cancelled_place_in_the_queue_gives_its_budget_back() {
    let mut stage = Stage::cards();
    stage.budget(40.0);
    stage.start("one", Some("one"), 50.0).unwrap();
    let left = |stage: &Stage| {
        let view = stage.engine.shared.get().budget_view();
        view.unwrap().unwrap().left_usd
    };
    queue_up(&mut stage);
    assert!(left(&stage) < 40.0);
    want_stop(&stage);
    stage.until(Phase::Stopped);
    // Still looked for, but Runpod said that nothing came of it.
    assert!(stage.engine.shared.get().loose[0].nothing);
    assert_eq!(left(&stage), 40.0);
    stage.fake.pass(2 * UNANSWERED);
    stage.tick();
    assert!(stage.engine.shared.get().loose.is_empty());
    assert_eq!(left(&stage), 40.0);
}

#[test]
fn a_pod_runpod_was_never_asked_for_costs_the_budget_nothing() {
    let mut stage = Stage::cards();
    stage.budget(40.0);
    stage.start("one", Some("one"), 50.0).unwrap();
    // As after a crash between saving the record and the call itself.
    let asked_at = stage.fake.now();
    let edit = |s: &mut Store| {
        let run = s.runs.first_mut().unwrap();
        run.set_phase(Phase::Starting, asked_at);
        run.pods.push(PodRecord {
            name: "clupiler-mac1-run1-gpu-1".into(),
            id: None,
            kind: PodKind::Gpu,
            asked_at,
            tried_at: asked_at,
            ended_at: None,
            rate: 1.0,
            stop_at: None,
            paid: 0.0,
            rate_from: None,
            late: false,
            confirmed: false,
        });
        Ok(())
    };
    stage.engine.shared.change(edit).unwrap();
    want_stop(&stage);
    stage.until(Phase::Stopped);
    let store = stage.engine.shared.get();
    assert!(store.loose.is_empty());
    assert_eq!(store.budget_view().unwrap().unwrap().left_usd, 40.0);
}

#[test]
fn a_chat_that_took_the_message_as_the_gpu_turned_off_is_not_told_twice() {
    let mut run = a_run(false);
    run.chat = Some("chat".into());
    let mut stage = Stage::new(run);
    stage.fake.play().healthy = true;
    stage.until(Phase::Ready);
    want_stop(&stage);
    stage.until(Phase::Stopping);
    let shared = &stage.engine.shared;
    assert!(shared.change(|s| Ok(told(s, "run1"))).unwrap());
    stage.until(Phase::Stopped);
    let now = stage.fake.now();
    assert!(to_tell(&mut stage.engine.shared.get(), "run1", now).is_none());
}

#[test]
fn a_failed_load_says_why_and_turns_the_pod_off() {
    let mut stage = Stage::new(a_run(false));
    stage.until(Phase::Loading);
    {
        let mut play = stage.fake.play();
        play.status = serde_json::json!({"state": "failed", "reason": "exit 1"});
        play.log = "torch.OutOfMemoryError: CUDA out of memory".into();
    }
    stage.until(Phase::Failed);
    let run = stage.run();
    assert!(run.note.unwrap().contains("did not fit on 2x GPU"));
    assert!(run.log.unwrap().contains("out of memory"));
    assert_eq!(stage.fake.play().running(), 0);
}

#[test]
fn lost_network_keeps_the_lease_short_and_never_claims_off() {
    let mut stage = Stage::ready();
    let lease = stage.run().off_at.unwrap();
    stage.fake.play().offline = true;
    for _ in 0..200 {
        stage.fake.pass(15);
        stage.step();
    }
    assert!(stage.engine.problem.is_some());
    assert_eq!(
        stage.run().phase,
        Phase::Stopping,
        "not off: Runpod has not said so"
    );
    {
        // Runpod stopped it by itself, at the lease, with no help from the Mac.
        let play = stage.fake.play();
        assert!(play.now > lease);
        assert_eq!(play.running(), 0);
    }
    stage.fake.play().offline = false;
    stage.until(Phase::Stopped);
    assert!(stage.fake.play().pods.is_empty());
}

#[test]
fn a_short_drop_reconnects() {
    let mut stage = Stage::ready();
    stage.fake.play().linked = false;
    stage.step();
    stage.step();
    assert_eq!(stage.fake.play().links, 2);
    assert_eq!(stage.run().phase, Phase::Ready);
}

#[test]
fn after_a_crash_the_same_pod_is_found_and_kept() {
    let mut stage = Stage::ready();
    let pod = stage.run().pods[0].id.clone();
    stage.relaunch();
    stage.step();
    stage.step();
    assert_eq!(stage.run().phase, Phase::Ready);
    assert_eq!(stage.run().pods[0].id, pod);
    let play = stage.fake.play();
    assert_eq!(
        (play.running(), play.asked.len(), play.linked),
        (1, 1, true)
    );
}

#[test]
fn a_lost_answer_never_makes_a_second_pod_or_volume() {
    let mut run = a_run(true);
    run.quote.volume_id = None;
    let mut stage = Stage::new(run);
    stage.fake.play().lose_answer = true;
    stage.step();
    stage.relaunch();
    stage.until(Phase::Downloading);
    assert_eq!(stage.fake.play().volumes.len(), 1);
    stage.fake.play().lose_answer = true;
    stage.step();
    assert!(stage.run().pods[0].id.is_none());
    stage.relaunch();
    stage.step();
    assert!(stage.run().pods[0].id.is_some());
    assert_eq!(stage.fake.play().pods.len(), 1);
}

#[test]
fn slow_lists_never_make_a_second_pod_or_volume() {
    let mut run = a_run(true);
    run.quote.volume_id = None;
    let mut stage = Stage::new(run);
    stage.fake.play().slow_list = true;
    stage.fake.play().lose_answer = true;
    stage.until(Phase::Downloading);
    assert_eq!(stage.fake.play().volumes.len(), 1);
    stage.fake.play().lose_answer = true;
    for _ in 0..30 {
        stage.step();
        stage.fake.pass(5);
    }
    assert!(stage.run().pods[0].id.is_some());
    assert_eq!(stage.fake.play().pods.len(), 1);
}

#[test]
fn a_repeated_create_is_the_same_request() {
    let mut stage = Stage::new(a_run(false));
    stage.step();
    stage.fake.play().lose_answer = true;
    stage.step();
    // Its list never shows the pod, so only the repeat can find it.
    stage.fake.pass(SETTLE + 1);
    let hidden = stage.fake.play().pods[0].made + 1000;
    stage.fake.play().pods[0].made = hidden;
    stage.fake.play().slow_list = true;
    stage.step();
    let play = stage.fake.play();
    assert_eq!(play.asked.len(), 2);
    assert_eq!(play.asked[0], play.asked[1]);
    assert_eq!(play.pods.len(), 1);
}

#[test]
fn a_no_after_a_lost_answer_still_watches_for_the_first_pod() {
    let mut stage = Stage::new(a_run(false));
    stage.step();
    stage.fake.play().lose_answer = true;
    stage.step();
    let late = stage.fake.play().pods.pop().unwrap();
    stage.fake.pass(SETTLE + 1);
    stage.fake.play().refuse = true;
    stage.step();
    stage.fake.play().pods.push(late);
    stage.until(Phase::Failed);
    assert_eq!(stage.fake.play().running(), 0);
}

#[test]
fn stop_right_after_a_lost_volume_answer_keeps_the_volume_in_the_list() {
    let mut run = a_run(true);
    run.quote.volume_id = None;
    let mut stage = Stage::new(run);
    stage.fake.play().slow_list = true;
    stage.fake.play().lose_answer = true;
    stage.step();
    want_stop(&stage);
    stage.until(Phase::Stopped);
    let store = stage.engine.shared.get();
    assert_eq!(store.volumes.len(), 1);
    assert_eq!(store.volumes[0].id.as_deref(), Some("vol1"));
}

#[test]
fn storage_without_an_answer_is_asked_for_once_and_looked_for_a_day() {
    let mut run = a_run(true);
    run.quote.volume_id = None;
    let mut stage = Stage::new(run);
    stage.fake.play().lose_answer = true;
    stage.step();
    let hidden = std::mem::take(&mut stage.fake.play().volumes);
    for _ in 0..30 {
        stage.fake.pass(30);
        stage.step();
    }
    assert_eq!(stage.run().phase, Phase::Failed);
    assert!(stage.fake.play().volumes.is_empty());
    assert!(stage.engine.shared.get().volumes[0].id.is_none());
    // It turns up after all, so it is in the list.
    stage.fake.play().volumes = hidden;
    stage.fake.pass(61);
    stage.tick();
    assert_eq!(
        stage.engine.shared.get().volumes[0].id.as_deref(),
        Some("vol1")
    );
    assert!(stage.tick().is_none());
}

#[test]
fn earlier_storage_can_still_turn_up_during_a_temporary_run() {
    let mut stage = Stage::new(a_run(true));
    stage.fake.play().lose_answer = true;
    stage.step();
    want_stop(&stage);
    let hidden = std::mem::take(&mut stage.fake.play().volumes);
    stage.until(Phase::Stopped);
    assert!(stage.engine.shared.get().volumes[0].id.is_none());
    stage
        .engine
        .shared
        .change(|store| {
            let mut next = temporary_run();
            next.id = "temporary".into();
            store.runs.push(next);
            Ok(())
        })
        .unwrap();
    stage.fake.play().volumes = hidden;
    stage.fake.pass(61);
    stage.until(Phase::Loading);
    assert_eq!(
        stage.engine.shared.get().volumes[0].id.as_deref(),
        Some("vol1")
    );
    assert_eq!(stage.run().quote.volume_id, None);
    assert_eq!(stage.fake.play().volumes.len(), 1);
}

#[test]
fn storage_that_never_turns_up_is_forgotten_after_a_day() {
    let mut run = a_run(true);
    run.quote.volume_id = None;
    let mut stage = Stage::new(run);
    stage.fake.play().lose_answer = true;
    stage.step();
    stage.fake.play().volumes.clear();
    want_stop(&stage);
    stage.until(Phase::Stopped);
    assert_eq!(stage.engine.shared.get().volumes.len(), 1);
    stage.fake.pass(DAY + 1);
    stage.tick();
    assert!(stage.engine.shared.get().volumes.is_empty());
}

#[test]
fn storage_is_compared_by_its_whole_monthly_price() {
    let mut run = a_run(true);
    run.quote.volume_id = None;
    // The fake asks $0.07 a GB: $7.00 for these 100 GB.
    run.quote.storage_month = 6.9;
    let mut stage = Stage::new(run);
    stage.until(Phase::Failed);
    assert!(stage.fake.play().volumes.is_empty());
    assert!(stage.run().note.unwrap().contains("$6.90 to $7.00"));
}

#[test]
fn a_finished_download_never_starts_a_second_machine() {
    let mut run = a_run(true);
    run.quote.volume_id = None;
    let mut stage = Stage::new(run);
    stage.until(Phase::Downloading);
    stage.step();
    {
        let mut play = stage.fake.play();
        play.status = serde_json::json!({"state": "done", "done": 1, "total": 1});
        play.lose_delete = true;
    }
    stage.step();
    stage.until(Phase::WaitingGpu);
    let downloads = |play: &Play| {
        let cpu = |p: &&NewPod| matches!(p.compute, Compute::Cpu { .. });
        play.asked.iter().filter(cpu).count()
    };
    assert_eq!(downloads(&stage.fake.play()), 1);
}

#[test]
fn a_known_pod_is_turned_off_even_when_the_lists_fail() {
    let mut stage = Stage::ready();
    stage
        .engine
        .shared
        .change(|store| {
            let run = store.runs.first_mut().unwrap();
            let mut lost = run.pods[0].clone();
            lost.name = "lost".into();
            lost.id = None;
            run.pods.insert(0, lost);
            Ok(())
        })
        .unwrap();
    stage.fake.play().lists_down = true;
    want_stop(&stage);
    stage.step();
    // Runpod said to wait 40 seconds, so that is what it does.
    assert_eq!(stage.tick(), Some(40));
    assert_eq!(stage.fake.play().running(), 0);
    assert_eq!(stage.run().phase, Phase::Stopping);
    stage.fake.play().lists_down = false;
    stage.fake.pass(SETTLE);
    stage.until(Phase::Stopped);
}

#[test]
fn a_stop_click_holds_when_the_disk_is_full() {
    let mut stage = Stage::ready();
    // No file can be written where a folder should be.
    std::fs::remove_dir_all(&stage.dir).unwrap();
    std::fs::write(&stage.dir, "full").unwrap();
    stage
        .engine
        .shared
        .hold(|store| {
            store.runs.first_mut().unwrap().stop_wanted = Some(StopReason::User);
            Ok(())
        })
        .unwrap();
    stage.until(Phase::Stopped);
    assert_eq!(stage.fake.play().running(), 0);
    std::fs::remove_file(&stage.dir).unwrap();
}

#[test]
fn the_first_stop_time_already_keeps_to_the_limit() {
    let mut run = a_run(false);
    run.quote.setup.quiet_minutes = 120;
    // 4.01 an hour: about 37 minutes, less the slack.
    run.limit_usd = 2.5;
    let mut stage = Stage::new(run);
    stage.step();
    stage.fake.play().lose_answer = true;
    // The check in `step` sees the pod as it was made, before any renewal.
    stage.step();
    assert_eq!(stage.fake.play().running(), 1);
}

#[test]
fn a_dearer_gpu_is_not_started() {
    let mut stage = Stage::new(a_run(false));
    stage.fake.play().gpu_price = 4.5;
    stage.until(Phase::Failed);
    assert!(stage.fake.play().asked.is_empty());
    assert!(stage
        .run()
        .note
        .unwrap()
        .contains("went up from $4.01 to $4.51"));
}

#[test]
fn a_pod_that_costs_more_than_the_card_is_turned_off() {
    let mut stage = Stage::new(a_run(false));
    stage.fake.play().gpu_cost = 6.0;
    stage.until(Phase::Failed);
    assert_eq!(stage.fake.play().running(), 0);
    assert!(stage.run().note.unwrap().contains("$6.01 an hour"));
}

#[test]
fn a_price_that_rises_while_on_counts_for_the_limit() {
    let mut stage = Stage::ready();
    for round in 1..60 {
        stage.fake.play().metrics = metrics(1, round * 100);
        stage.fake.pass(15);
        stage.step();
    }
    let before = stage.run().spent_usd;
    stage.fake.play().pods[0].view.cost_hour = 12.0;
    stage.fake.pass(15);
    stage.step();
    assert!(stage.run().pods[0].rate > 12.0);
    // What is past stays at the old price.
    assert!(stage.run().spent_usd < before + 0.11);
    for round in 60..460 {
        stage.fake.play().metrics = metrics(1, round * 100);
        stage.fake.pass(15);
        stage.step();
    }
    let run = stage.run();
    assert_eq!(run.stop_reason, Some(StopReason::Limit));
    assert!(run.spent_usd <= run.limit_usd);
}

#[test]
fn no_gpu_is_rented_for_the_last_few_minutes() {
    let mut run = a_run(false);
    run.limit_usd = 0.7;
    let mut stage = Stage::new(run);
    stage.until(Phase::Stopped);
    assert!(stage.fake.play().asked.is_empty());
    assert_eq!(stage.run().stop_reason, Some(StopReason::Limit));
}

#[test]
fn no_gpu_is_rented_for_the_last_few_minutes_of_the_time() {
    let mut run = a_run(false);
    run.end_by = T0 + 11 * 60;
    let mut stage = Stage::new(run);
    stage.until(Phase::Stopped);
    assert!(stage.fake.play().asked.is_empty());
    assert_eq!(stage.run().stop_reason, Some(StopReason::Time));
}

#[test]
fn a_model_that_never_loads_is_turned_off_even_without_answers_from_the_pod() {
    let mut stage = Stage::new(a_run(false));
    stage.until(Phase::Loading);
    stage.fake.play().exec_down = true;
    for _ in 0..((LOAD_TIMEOUT + LINK_GRACE) / 8 + 10) {
        stage.fake.pass(8);
        stage.step();
    }
    assert_eq!(stage.run().phase, Phase::Failed);
    assert_eq!(stage.fake.play().running(), 0);
}

#[test]
fn hours_away_do_not_count_as_spent() {
    let mut stage = Stage::ready();
    stage.step();
    let off_at = stage.run().off_at.unwrap();
    assert_eq!(stage.run().off_why, Some(StopReason::Quiet));
    stage.fake.pass(10 * 3600);
    stage.relaunch();
    stage.until(Phase::Stopped);
    let run = stage.run();
    assert_eq!(run.stop_reason, Some(StopReason::Quiet));
    assert!(run.pods[0].ended_at.unwrap() <= off_at + SETTLE);
    assert!(run.spent_usd < 2.0, "{}", run.spent_usd);
}

#[test]
fn stop_after_a_lost_answer_still_removes_the_pod() {
    let mut stage = Stage::new(a_run(false));
    stage.step();
    stage.fake.play().lose_answer = true;
    stage.step();
    assert_eq!(stage.fake.play().running(), 1);
    stage
        .engine
        .shared
        .change(|store| {
            store.runs.first_mut().unwrap().stop_wanted = Some(StopReason::User);
            Ok(())
        })
        .unwrap();
    stage.until(Phase::Stopped);
    assert_eq!(stage.fake.play().running(), 0);
}

#[test]
fn the_limit_turns_it_off_even_in_use() {
    let mut run = a_run(false);
    run.limit_usd = 3.0;
    let mut stage = Stage::new(run);
    stage.fake.play().healthy = true;
    stage.until(Phase::Ready);
    for round in 1..400 {
        stage.fake.play().metrics = metrics(1, round * 100);
        stage.fake.pass(15);
        stage.step();
    }
    let run = stage.run();
    assert_eq!(run.stop_reason, Some(StopReason::Limit));
    assert_eq!(run.phase, Phase::Stopped);
    assert!(run.spent_usd <= 3.0, "{}", run.spent_usd);
}

#[test]
fn the_time_turns_it_off_even_in_use() {
    let mut stage = Stage::ready();
    for round in 1..520 {
        stage.fake.play().metrics = metrics(1, round * 100);
        stage.fake.pass(15);
        stage.step();
    }
    assert_eq!(stage.run().stop_reason, Some(StopReason::Time));
    assert_eq!(stage.fake.play().running(), 0);
}

#[test]
fn off_is_said_only_after_runpod_confirms() {
    let mut stage = Stage::ready();
    stage.fake.play().delete_sticks = true;
    stage
        .engine
        .shared
        .change(|store| {
            store.runs.first_mut().unwrap().stop_wanted = Some(StopReason::User);
            Ok(())
        })
        .unwrap();
    for _ in 0..5 {
        stage.step();
    }
    assert_eq!(stage.run().phase, Phase::Stopping);
    stage.fake.play().delete_sticks = false;
    stage.until(Phase::Stopped);
}

#[test]
fn strange_pods_are_listed_and_never_touched() {
    let mut stage = Stage::ready();
    {
        let mut play = stage.fake.play();
        let mut other = play.pods[0].clone();
        other.view.id = "theirs".into();
        // Looks like one of ours, but this Mac has no record of it.
        other.view.name = "other-clupiler-mac1-run1-gpu-1".into();
        other.view.stop_at = None;
        play.pods.push(other);
    }
    let unknown = stage.engine.unknown().unwrap();
    assert_eq!(unknown.len(), 1);
    assert_eq!(unknown[0].id, "theirs");
    stage
        .engine
        .shared
        .change(|store| {
            store.runs.first_mut().unwrap().stop_wanted = Some(StopReason::User);
            Ok(())
        })
        .unwrap();
    stage.until(Phase::Stopped);
    assert!(!stage.fake.play().deleted.contains(&"theirs".to_string()));
    assert_eq!(stage.fake.play().pods.len(), 1);
}

#[test]
fn a_refused_repeat_takes_a_new_name_and_a_late_pod_is_removed() {
    let mut stage = Stage::new(a_run(false));
    stage.fake.play().conflict = true;
    stage.until(Phase::Starting);
    let run = stage.run();
    assert_eq!(run.pods.len(), 2);
    assert_ne!(run.pods[0].name, run.pods[1].name);
    {
        let mut play = stage.fake.play();
        let mut late = play.pods[0].clone();
        late.view.id = "late".into();
        late.view.name = run.pods[0].name.clone();
        play.pods.push(late);
    }
    assert!(stage.engine.unknown().unwrap().is_empty());
    stage.fake.pass(61);
    stage.tick();
    let play = stage.fake.play();
    assert_eq!(play.deleted, ["late"]);
    assert_eq!(play.running(), 1);
}

#[test]
fn a_repeat_that_is_refused_never_brings_a_second_pod() {
    let mut stage = Stage::new(a_run(false));
    stage.step();
    stage.fake.play().lose_answer = true;
    stage.step();
    let hidden = stage.fake.play().pods.pop().unwrap();
    for _ in 0..4 {
        stage.fake.pass(SETTLE + 1);
        stage.fake.play().conflict = true;
        stage.step();
    }
    let run = stage.run();
    assert_eq!(run.pods.len(), 1);
    assert!(run.pods[0].ended_at.is_none());
    // It shows up after all, and is the one that is used.
    stage.fake.play().pods.push(hidden);
    stage.until(Phase::Starting);
    assert_eq!(stage.fake.play().pods.len(), 1);
}

#[test]
fn a_lost_answer_and_then_sold_out_ends_the_run() {
    let mut stage = Stage::new(a_run(false));
    stage.step();
    stage.fake.play().lose_answer = true;
    stage.step();
    stage.fake.play().pods.clear();
    stage.fake.play().sold_out = true;
    for _ in 0..40 {
        stage.fake.pass(30);
        stage.step();
        assert_ne!(stage.run().phase, Phase::NoStock);
    }
    assert_eq!(stage.run().phase, Phase::Failed);
    assert_eq!(stage.run().pods.len(), 1);
    assert!(!stage.engine.shared.get().loose.is_empty());
}

#[test]
fn a_pod_that_turns_up_after_the_stop_is_removed_and_counted() {
    let mut stage = Stage::new(a_run(false));
    stage.step();
    stage.fake.play().lose_answer = true;
    stage.step();
    let late = stage.fake.play().pods.pop().unwrap();
    want_stop(&stage);
    stage.fake.pass(SETTLE + 1);
    stage.until(Phase::Stopped);
    // Another round is asked for while it may still come.
    assert_eq!(stage.tick(), Some(60));
    {
        let mut play = stage.fake.play();
        play.pods.push(late);
        play.delete_fails = true;
    }
    stage.fake.pass(61);
    stage.tick();
    stage.fake.play().delete_fails = false;
    stage.fake.pass(120);
    stage.tick();
    assert_eq!(stage.fake.play().running(), 0);
    let run = stage.run();
    assert_eq!(run.pods.len(), 1);
    // Counted until it was really gone, not until the first try.
    assert_eq!(run.pods[0].ended_at, Some(stage.fake.now()));
    assert!(run.spent_usd > 0.3, "{}", run.spent_usd);
    stage.fake.pass(DAY);
    stage.tick();
    assert!(stage.engine.shared.get().loose.is_empty());
    assert!(stage.tick().is_none());
}

#[test]
fn a_busy_answer_to_a_repeat_never_brings_a_second_pod() {
    let mut stage = Stage::new(a_run(false));
    stage.step();
    stage.fake.play().lose_answer = true;
    stage.step();
    let hidden = stage.fake.play().pods.pop().unwrap();
    stage.fake.pass(SETTLE + 1);
    stage.fake.play().busy = true;
    stage.step();
    let run = stage.run();
    assert_eq!(run.pods.len(), 1);
    assert!(run.pods[0].ended_at.is_none());
    stage.fake.play().pods.push(hidden);
    stage.until(Phase::Starting);
    assert_eq!(stage.fake.play().pods.len(), 1);
}

#[test]
fn a_late_pod_is_removed_while_the_queue_list_is_down() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    deliver(&stage);
    stage.fake.play().queue_down = true;
    forget_place(&stage);
    want_stop(&stage);
    stage.tick();
    stage.tick();
    assert_eq!(stage.fake.play().running(), 0);
    stage.fake.play().queue_down = false;
    stage.until(Phase::Stopped);
    assert_eq!(stage.run().pods.len(), 1);
}

#[test]
fn a_pod_from_the_queue_gets_its_stop_time_on_a_full_disk() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    deliver(&stage);
    std::fs::remove_dir_all(&stage.dir).unwrap();
    std::fs::write(&stage.dir, "full").unwrap();
    // The check in `step` fails if the pod is still without a stop time here.
    stage.step();
    assert_eq!(stage.run().phase, Phase::Starting);
    std::fs::remove_file(&stage.dir).unwrap();
}

#[test]
fn nothing_is_rented_on_a_full_disk() {
    for needs_download in [false, true] {
        let mut run = a_run(needs_download);
        run.quote.volume_id = None;
        let mut stage = Stage::new(run);
        std::fs::remove_dir_all(&stage.dir).unwrap();
        std::fs::write(&stage.dir, "full").unwrap();
        for _ in 0..5 {
            stage.step();
            stage.fake.pass(15);
        }
        assert!(stage.fake.play().asked.is_empty());
        assert!(stage.fake.play().volumes.is_empty());
        std::fs::remove_file(&stage.dir).unwrap();
    }
}

#[test]
fn a_crash_before_the_price_check_still_checks_the_price() {
    let mut stage = Stage::new(a_run(false));
    stage.until(Phase::Starting);
    stage.fake.play().pods[0].view.cost_hour = 6.0;
    stage.relaunch();
    stage.until(Phase::Failed);
    assert!(stage.run().note.unwrap().contains("$6.01 an hour"));
}

#[test]
fn a_late_pod_counts_as_running_until_it_is_deleted() {
    let mut stage = Stage::new(a_run(false));
    stage.fake.play().conflict = true;
    stage.until(Phase::Starting);
    let first = stage.run().pods[0].name.clone();
    {
        let mut play = stage.fake.play();
        play.healthy = true;
        play.metrics = metrics(0, 0);
        let mut late = play.pods[0].clone();
        late.view.id = "late".into();
        late.view.name = first;
        play.pods.push(late);
        play.delete_fails = true;
    }
    stage.fake.pass(61);
    stage.tick();
    let open = |run: &Run| run.pods.iter().filter(|p| p.ended_at.is_none()).count();
    assert_eq!(open(&stage.run()), 2);
    stage.until(Phase::Ready);
    // Never taken for the pod the model runs on.
    assert_eq!(stage.fake.play().links, 1);
    {
        // This time it works, but the answer is lost.
        let mut play = stage.fake.play();
        play.delete_fails = false;
        play.lose_delete = true;
    }
    for _ in 0..2 {
        stage.fake.pass(61);
        stage.tick();
    }
    assert_eq!(open(&stage.run()), 1);
    assert_eq!(stage.fake.play().running(), 1);
    assert_eq!(stage.run().phase, Phase::Ready);
}

#[test]
fn a_run_is_not_over_while_a_pod_found_at_the_last_moment_is_on() {
    let mut stage = Stage::ready();
    let shared = stage.engine.shared.clone();
    let mut late = stage.run().pods[0].clone();
    late.id = Some("late".into());
    late.late = true;
    {
        let mut play = stage.fake.play();
        let (view, made) = (play.pods[0].view.clone(), play.now);
        play.pods.push(FakePod {
            view: PodView {
                id: "late".into(),
                ..view
            },
            made,
            gpu: true,
        });
        play.on_forget = Some(Box::new(move || {
            let found = |s: &mut Store| {
                s.runs[0].pods.push(late);
                Ok(())
            };
            shared.change(found).unwrap();
        }));
    }
    want_stop(&stage);
    while stage.fake.play().on_forget.is_some() {
        stage.step();
    }
    assert_eq!(stage.run().phase, Phase::Stopping);
    stage.until(Phase::Stopped);
    assert_eq!(stage.fake.play().running(), 0);
    let past = &stage.engine.shared.get().past[0];
    assert!(past.pods.iter().all(|p| p.ended_at.is_some()));
}

#[test]
fn a_pod_from_a_cancelled_place_holds_the_budget_until_it_is_gone() {
    let mut stage = Stage::cards();
    stage.budget(40.0);
    stage.start("one", Some("one"), 50.0).unwrap();
    let name = {
        queue_up(&mut stage);
        stage.run().queued_name.unwrap()
    };
    want_stop(&stage);
    stage.until(Phase::Stopped);
    let used = |stage: &Stage| stage.engine.shared.get().together().used_usd;
    assert_eq!(used(&stage), 0.0);
    deliver(&stage);
    {
        let mut play = stage.fake.play();
        play.pods.last_mut().unwrap().view.name = name;
        play.delete_fails = true;
    }
    stage.fake.pass(61);
    stage.tick();
    assert_eq!(used(&stage), 20.0);
    // No run is on, so the page lists the pod itself.
    assert_eq!(stage.engine.unknown().unwrap().len(), 1);
    stage.fake.play().delete_fails = false;
    for _ in 0..2 {
        stage.fake.pass(61);
        stage.tick();
    }
    assert_eq!(stage.fake.play().running(), 0);
    assert_eq!(used(&stage), 0.0);
}

#[test]
fn a_late_pod_gives_its_limit_back_once_it_is_gone_even_if_lists_or_answers_miss_it() {
    for listed in [true, false] {
        late_pod(listed);
    }
}

#[test]
fn a_late_pod_with_the_name_of_one_that_is_gone_keeps_its_limit_until_it_is_gone_too() {
    let mut stage = Stage::cards();
    stage.budget(40.0);
    stage.start("one", Some("one"), 50.0).unwrap();
    queue_up(&mut stage);
    let name = stage.run().queued_name.unwrap();
    want_stop(&stage);
    stage.until(Phase::Stopped);
    deliver(&stage);
    {
        let mut play = stage.fake.play();
        play.pods.last_mut().unwrap().view.name = name;
        play.delete_fails = true;
    }
    stage.fake.pass(61);
    stage.tick();
    // The first drops out of the list, and a second one is removed without trouble.
    {
        let mut play = stage.fake.play();
        play.delete_fails = false;
        play.queue.clear();
        let mut second = play.pods.last().unwrap().clone();
        second.view.id = "later".into();
        play.slow_list = true;
        play.pods.last_mut().unwrap().made = i64::MAX / 2;
        play.pods.push(second);
    }
    let used = |stage: &Stage| stage.engine.shared.get().together().used_usd;
    stage.fake.pass(61);
    stage.tick();
    let end = |stage: &Stage| {
        let pods = &stage.engine.shared.get().past[0].pods;
        let second = pods.iter().find(|p| p.id.as_deref() == Some("later"));
        second.unwrap().ended_at
    };
    let ended = end(&stage);
    assert_eq!(stage.fake.play().deleted, ["later", "late"]);
    assert_eq!(used(&stage), 20.0);
    for _ in 0..3 {
        assert_eq!(used(&stage), 20.0);
        stage.fake.pass(61);
        stage.tick();
    }
    assert_eq!(used(&stage), 0.0);
    assert_eq!(end(&stage), ended);
}

fn late_pod(listed: bool) {
    let mut stage = Stage::cards();
    stage.budget(40.0);
    stage.start("one", Some("one"), 50.0).unwrap();
    queue_up(&mut stage);
    let name = stage.run().queued_name.unwrap();
    want_stop(&stage);
    stage.until(Phase::Stopped);
    deliver(&stage);
    {
        let mut play = stage.fake.play();
        play.pods.last_mut().unwrap().view.name = name;
        play.delete_fails = true;
    }
    stage.fake.pass(61);
    stage.tick();
    let used = |stage: &Stage| stage.engine.shared.get().together().used_usd;
    assert_eq!(used(&stage), 20.0);
    let spent = |stage: &Stage| stage.engine.shared.get().past[0].spent_usd;
    let before = spent(&stage);
    // Its removal is never confirmed, and it is only found gone long after.
    stage.fake.play().delete_fails = false;
    stage.fake.pass(3 * 86_400);
    if listed {
        // Missed once, then back with a removal that fails: the wait starts over.
        let back = std::mem::take(&mut stage.fake.play().pods);
        stage.tick();
        {
            let mut play = stage.fake.play();
            play.pods = back;
            play.delete_fails = true;
        }
        stage.fake.pass(61);
        stage.tick();
        {
            let mut play = stage.fake.play();
            play.pods.clear();
            play.delete_fails = false;
        }
        stage.fake.pass(61);
    } else {
        {
            let mut play = stage.fake.play();
            play.slow_list = true;
            play.queue.clear();
            play.pods.last_mut().unwrap().made = i64::MAX / 2;
        }
        stage.tick();
        assert_eq!(stage.fake.play().running(), 0);
        assert_eq!(used(&stage), 20.0);
        stage.fake.pass(61);
    }
    // One look that misses it is not enough: Runpod's reading can be behind.
    stage.tick();
    assert!(used(&stage) >= 20.0);
    stage.fake.pass(61);
    stage.tick();
    assert!(used(&stage) >= 20.0);
    stage.fake.pass(61);
    stage.tick();
    assert_eq!(used(&stage), 0.0);
    assert!(spent(&stage) > before);
    let store = stage.engine.shared.get();
    assert!(store.loose.is_empty() && !store.past[0].unseen);
    assert!(stage.engine.unknown().unwrap().is_empty());
}

#[test]
fn a_pod_that_was_never_seen_is_not_followed_by_another() {
    let mut stage = Stage::new(a_run(false));
    stage.step();
    stage.fake.play().lose_answer = true;
    stage.step();
    stage.fake.play().pods.clear();
    let asked = stage.fake.play().asked.len();
    for _ in 0..30 {
        stage.fake.play().conflict = true;
        stage.fake.pass(60);
        stage.tick();
    }
    assert_eq!(stage.run().phase, Phase::Failed);
    let play = stage.fake.play();
    assert!(play.asked[asked..].iter().all(|p| *p == play.asked[0]));
}

#[test]
fn a_stop_click_during_a_round_never_gets_a_longer_stop_time() {
    let mut stage = Stage::ready();
    stage.fake.play().metrics = metrics(1, 900);
    stage.fake.pass(200);
    let before = stage.fake.play().pods[0].view.stop_at;
    let shared = stage.engine.shared.clone();
    stage.fake.play().click_stop = Some(shared);
    stage.step();
    let after = stage.fake.play().pods.first().map(|p| p.view.stop_at);
    assert!(after.is_none_or(|after| after == before));
    stage.until(Phase::Stopped);
}

#[test]
fn a_pod_from_the_queue_that_is_off_already_is_removed() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    deliver(&stage);
    forget_place(&stage);
    {
        let mut play = stage.fake.play();
        play.queue.clear();
        play.pods[0].view.status = "EXITED".into();
    }
    for _ in 0..8 {
        stage.fake.pass(15);
        stage.tick();
    }
    assert!(stage.run().phase.over());
    assert!(stage.fake.play().pods.is_empty());
}

#[test]
fn a_refused_shorter_stop_time_turns_it_off() {
    let mut stage = Stage::ready();
    let limit = stage.run().limit_usd;
    stage.fake.play().no_stop_at = true;
    // Six minutes at this price is the whole limit.
    stage.fake.play().pods[0].view.cost_hour = limit * 10.0;
    for _ in 0..6 {
        stage.fake.pass(15);
        stage.tick();
    }
    assert!(stage.run().phase.over());
    assert_eq!(stage.fake.play().running(), 0);
}

#[test]
fn a_gpu_from_the_queue_that_can_not_be_read_yet_is_waited_for() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    deliver(&stage);
    let pod = stage.fake.play().pods.pop().unwrap();
    stage.tick();
    assert_eq!(stage.run().phase, Phase::Queued);
    stage.fake.pass(30);
    stage.fake.play().pods.push(pod);
    stage.step();
    assert_eq!(stage.run().phase, Phase::Starting);
    assert_eq!(stage.fake.play().running(), 1);
}

#[test]
fn another_account_is_never_searched_for_loose_ends() {
    let mut stage = Stage::ready();
    want_stop(&stage);
    stage.until(Phase::Stopped);
    let until = stage.fake.now() + DAY;
    let edit = |store: &mut Store| {
        store.account = "two".into();
        store.loose.push(Loose {
            name: "x".into(),
            run: "run1".into(),
            account: "one".into(),
            until,
            nothing: false,
            ..Loose::default()
        });
        Ok(())
    };
    stage.engine.shared.change(edit).unwrap();
    stage.fake.pass(61);
    assert!(stage.tick().is_none());
    assert_eq!(stage.engine.shared.get().loose.len(), 1);
}

#[test]
fn a_pod_that_stopped_itself_is_open_until_it_is_deleted() {
    let mut stage = Stage::ready();
    {
        let mut play = stage.fake.play();
        play.pods[0].view.status = "EXITED".into();
        play.delete_fails = true;
    }
    for _ in 0..10 {
        stage.fake.pass(15);
        stage.tick();
    }
    assert_eq!(stage.run().phase, Phase::Stopping);
    assert!(stage.run().pods[0].ended_at.is_none());
    stage.fake.play().delete_fails = false;
    for _ in 0..5 {
        stage.fake.pass(15);
        stage.tick();
    }
    assert!(stage.run().phase.over());
    assert!(stage.fake.play().pods.is_empty());
}

#[test]
fn a_higher_price_shortens_the_stop_time_on_a_full_disk() {
    let mut stage = Stage::ready();
    let limit = stage.run().limit_usd;
    std::fs::remove_dir_all(&stage.dir).unwrap();
    std::fs::write(&stage.dir, "full").unwrap();
    stage.fake.play().pods[0].view.cost_hour = limit * 6.0;
    stage.fake.pass(20);
    stage.tick();
    let now = stage.fake.now();
    let run = stage.run();
    assert!(run.pods[0].rate >= limit * 6.0);
    let at = stage.fake.play().pods.first().and_then(|p| p.view.stop_at);
    // A sixth of an hour at this price is the whole limit.
    assert!(at.is_none_or(|at| at <= now + 600), "{at:?} {now}");
    std::fs::remove_file(&stage.dir).unwrap();
}

#[test]
fn a_price_that_rose_while_away_counts_from_the_last_look() {
    let mut stage = Stage::ready();
    stage.fake.pass(15);
    stage.step();
    let before = stage.run().spent_usd;
    stage.fake.play().offline = true;
    for _ in 0..8 {
        stage.fake.pass(15);
        stage.step();
    }
    {
        let mut play = stage.fake.play();
        play.offline = false;
        play.pods[0].view.cost_hour = 8.0;
    }
    stage.step();
    // 120 seconds at 8.01 an hour, not at 4.01.
    assert!(stage.run().spent_usd >= before + 0.26);
}

#[test]
fn a_dear_pod_from_the_queue_is_turned_off_even_if_its_stop_time_fails() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    deliver(&stage);
    stage.fake.play().pods[0].view.cost_hour = 9.0;
    stage.tick();
    assert_eq!(stage.run().phase, Phase::Stopping);
    stage.until(Phase::Failed);
    assert_eq!(stage.fake.play().running(), 0);
}

#[test]
fn a_new_pod_that_can_not_be_read_yet_is_never_followed_by_another() {
    for download in [true, false] {
        let mut stage = Stage::new(a_run(download));
        while stage.fake.play().pods.is_empty() {
            stage.step();
        }
        let pod = stage.fake.play().pods.pop().unwrap();
        stage.fake.pass(20);
        stage.step();
        assert!(!stage.run().phase.over());
        assert_eq!(stage.run().pods.len(), 1);
        assert!(stage.run().pods[0].ended_at.is_none());
        stage.fake.play().pods.push(pod);
        stage.fake.pass(20);
        stage.step();
        assert_eq!(stage.engine.problem, None);
        assert_eq!(stage.fake.play().asked.len(), 1);
    }
}

#[test]
fn a_new_pod_that_can_not_be_read_at_the_stop_is_removed_once_it_shows() {
    let mut stage = Stage::new(a_run(false));
    while stage.fake.play().pods.is_empty() {
        stage.step();
    }
    let pod = stage.fake.play().pods.pop().unwrap();
    want_stop(&stage);
    for _ in 0..3 {
        stage.step();
    }
    assert_eq!(stage.run().phase, Phase::Stopping);
    stage.fake.play().pods.push(pod);
    stage.until(Phase::Stopped);
    assert_eq!(stage.fake.play().running(), 0);
}

#[test]
fn a_new_place_that_is_not_shown_yet_is_not_called_off() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    let places = std::mem::take(&mut stage.fake.play().queue);
    want_stop(&stage);
    for _ in 0..3 {
        stage.step();
    }
    assert_eq!(stage.run().phase, Phase::Stopping);
    stage.fake.play().queue = places;
    deliver(&stage);
    stage.tick();
    stage.until(Phase::Stopped);
    assert_eq!(stage.fake.play().running(), 0);
}

#[test]
fn a_second_download_machine_gets_its_own_time_to_start() {
    let mut stage = Stage::new(a_run(true));
    stage.fake.play().status = serde_json::json!({"state": "downloading", "done": 5, "total": 10});
    while stage.fake.play().pods.is_empty() {
        stage.step();
    }
    stage.step();
    // The Mac sleeps past the stop time.
    stage.fake.pass(20 * 60);
    assert_eq!(stage.fake.play().running(), 0);
    stage.fake.play().status = serde_json::json!({"state": "starting"});
    for _ in 0..4 {
        stage.step();
        stage.fake.pass(5);
    }
    assert_eq!(stage.run().phase, Phase::Downloading);
    assert_eq!(stage.fake.play().running(), 1);
}

#[test]
fn a_known_place_that_can_not_be_read_yet_is_waited_for() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    let places = std::mem::take(&mut stage.fake.play().queue);
    stage.tick();
    assert_eq!(stage.run().phase, Phase::Queued);
    stage.fake.pass(30);
    stage.fake.play().queue = places;
    stage.step();
    assert_eq!(stage.engine.problem, None);
    // Gone for good.
    stage.fake.play().queue.clear();
    stage.until(Phase::Failed);
}

#[test]
fn a_key_that_may_not_delete_can_be_replaced() {
    let mut stage = Stage::ready();
    stage.step();
    assert!(!stage.engine.refused());
    stage.fake.play().read_only = true;
    want_stop(&stage);
    stage.step();
    stage.step();
    assert!(!stage.run().phase.over());
    assert!(stage.engine.refused());
    stage.fake.play().read_only = false;
    stage.until(Phase::Stopped);
    stage.step();
    assert!(!stage.engine.refused());
}

#[test]
fn storage_with_half_a_model_is_used_again() {
    let mut stage = Stage::new(a_run(true));
    let key = pod::model_key(&stage.run().quote.setup);
    stage.until(Phase::Downloading);
    while stage.fake.play().pods.is_empty() {
        stage.step();
    }
    let store = stage.engine.shared.get();
    let id = store.storage_for(&key, 100).unwrap().id.clone();
    assert!(id.is_some());
    assert!(store.storage_for(&key, 101).is_none());
    assert!(store.storage_for("other", 1).is_none());
    want_stop(&stage);
    stage.until(Phase::Stopped);
    let mut again = a_run(true);
    again.id = "run2".into();
    again.quote.volume_id = id;
    again.started_at = stage.fake.now();
    again.end_by = stage.fake.now() + 120 * 60;
    let edit = |store: &mut Store| {
        store.runs.push(again);
        Ok(())
    };
    stage.engine.shared.change(edit).unwrap();
    stage.fake.play().status = serde_json::json!({"state": "done"});
    stage.until(Phase::WaitingGpu);
    assert_eq!(stage.fake.play().volumes.len(), 1);
    let store = stage.engine.shared.get();
    assert_eq!(store.storage_for(&key, 1).unwrap().models, [key]);
}

#[test]
fn a_gpu_that_comes_from_the_queue_just_at_the_stop_is_waited_for() {
    let mut stage = Stage::new(a_run(false));
    queue_up(&mut stage);
    stage.fake.pass(600);
    deliver(&stage);
    let pod = stage.fake.play().pods.pop().unwrap();
    want_stop(&stage);
    for _ in 0..3 {
        stage.step();
    }
    assert_eq!(stage.run().phase, Phase::Stopping);
    stage.fake.play().pods.push(pod);
    stage.tick();
    stage.step();
    stage.until(Phase::Stopped);
    assert_eq!(stage.fake.play().running(), 0);
}

#[test]
fn storage_without_an_answer_blocks_a_second_one_for_the_same_model() {
    let mut stage = Stage::new(a_run(true));
    let key = pod::model_key(&stage.run().quote.setup);
    stage.fake.play().lose_answer = true;
    stage.fake.play().slow_list = true;
    stage.step();
    let store = stage.engine.shared.get();
    assert_eq!(
        store.storage_pending(&key, UNANSWERED),
        Some(T0 + UNANSWERED)
    );
    assert_eq!(store.storage_pending("other", UNANSWERED), None);
    stage.fake.pass(61);
    stage.step();
    let store = stage.engine.shared.get();
    assert_eq!(store.storage_pending(&key, UNANSWERED), None);
}
