//! Rent a GPU on Runpod, run a model on it, and make sure it goes off again.
//! `engine.rs` is the only code that makes or removes pods. Commands here leave wishes for it.
//! Commands marked "click" are for the window only; no agent action reaches them.
mod api;
mod engine;
mod link;
mod pictures;
mod pod;
mod relay;
mod rules;
mod store;
mod supervisor;
pub mod types;

use crate::file_lock::FileLock;
use api::{ApiError, Created, ExecOut, NewPod, PodView, QueuedView, Runpod, VolumeView};
use engine::{Engine, Shared, World, MIN_LEFT, QUEUE_WAIT};
use link::{Keys, Link};
use rules::Prices;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use store::{Secrets, Store, ACCOUNT_KEY};
use tauri::{AppHandle, Emitter, Manager};
use types::*;

const CHANGED: &str = "runpod-changed";
const QUOTE_LIFE: i64 = 30 * 60;
const NO_KEY: &str = "Ask for a Runpod key card in the chat first.";

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs() as i64)
}

fn guard<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Default)]
struct Seen {
    problem: Option<String>,
    /// Runpod does not let the key turn things off.
    refused: HashSet<Option<String>>,
    problems: HashMap<String, String>,
    unknown: Vec<UnknownPod>,
    /// Dollars and when we asked. A pod check may succeed even if this failed.
    balance: Option<(f64, i64)>,
    checked_at: i64,
    /// When `unknown` was last read. Zero when the last check failed.
    unknown_at: i64,
    /// Windows with the page open.
    watchers: HashSet<(String, Option<String>)>,
    rev: u64,
    wake: u64,
    quitting: bool,
    refresh: bool,
    /// The window that puts the model in OpenCode for a run.
    menu_owner: HashMap<String, String>,
    /// Which window is telling a chat about a run, and until when only it may.
    telling: HashMap<String, (String, i64)>,
}

struct Service {
    dir: PathBuf,
    shared: Shared,
    secrets: Secrets,
    /// The account key, once read: the Keychain is asked only when a call needs it.
    key: Mutex<Option<String>>,
    /// Share one request without holding up snapshots.
    balance_reads: Mutex<()>,
    pictures: pictures::Jobs,
    seen: Mutex<Seen>,
    bell: Condvar,
    /// Start, queue and key changes, one at a time.
    clicks: Mutex<()>,
    /// Goes up with "Stop all", so a start still asking for prices then gives up.
    stops: AtomicU64,
    /// Chats deleted since the app opened. A price check can outlive its chat.
    gone_chats: Mutex<HashSet<String>>,
    /// Held while the app runs.
    _one: FileLock,
}

impl Service {
    fn forget_chat(&self, chat: &str) -> Result<(), String> {
        // Marked first: a card saved before this is dropped below, a later one is refused.
        guard(&self.gone_chats).insert(chat.into());
        self.shared.change(|store| {
            store.forget_chat(chat);
            Ok(())
        })
    }

    /// Ask this under the store lock, right before a card is saved.
    fn check_chat_kept(&self, chat: &str) -> Result<(), String> {
        if guard(&self.gone_chats).contains(chat) {
            return Err("That chat was deleted.".into());
        }
        Ok(())
    }

    fn saved_cloud(&self) -> Result<Runpod, String> {
        let key = self.secrets.get(ACCOUNT_KEY)?.ok_or(NO_KEY)?;
        Ok(Runpod::for_key(&key))
    }

    fn cloud(&self) -> Result<Runpod, String> {
        let mut key = guard(&self.key);
        if key.is_none() {
            *key = self.secrets.get(ACCOUNT_KEY)?;
        }
        let saved = key.clone().ok_or_else(|| NO_KEY.to_string())?;
        drop(key);
        Ok(Runpod::for_key(&saved))
    }

    fn balance(&self, fresh: bool) -> Result<f64, String> {
        let _one = guard(&self.balance_reads);
        read_balance(&self.seen, &self.cloud()?, unix_now(), fresh)
    }

    fn wake(&self, refresh: bool) {
        let mut seen = guard(&self.seen);
        seen.wake = seen.wake.wrapping_add(1);
        seen.refresh |= refresh;
        self.bell.notify_all();
    }

    fn snapshot(&self) -> Snapshot {
        // The number and what it stands for are read under one lock, so they keep the same order.
        let mut seen = guard(&self.seen);
        seen.rev += 1;
        let mut store = self.shared.get();
        let now = unix_now();
        store.prune(now);
        let mut problem = seen.problem.clone();
        let budget = store.budget_view().unwrap_or_else(|error| {
            problem = Some(error);
            None
        });
        let together = store.together();
        for run in &mut store.runs {
            run.spent_usd = rules::spent(&run.pods, now);
            run.limit_at = rules::limit_time(&run.pods, run.limit_usd, now);
            if let Some(why) = seen.problems.get(&run.id) {
                problem.get_or_insert_with(|| format!("{}: {why}", run.quote.setup.model));
            }
            if run.phase == Phase::Ready && run.stop_wanted.is_none() {
                run.local_url = match run.quote.setup.kind {
                    Kind::Text => run.local_port.map(local_url),
                    Kind::Image => self
                        .pictures
                        .port(&run.id)
                        .ok()
                        .map(|port| format!("http://127.0.0.1:{port}")),
                };
            }
        }
        Snapshot {
            rev: seen.rev,
            has_key: store.has_key,
            balance_usd: seen.balance.map(|(usd, _)| usd),
            quotes: store.quotes,
            asks: store.asks,
            budget,
            together,
            runs: store.runs,
            past: store.past,
            setups: store.setups,
            volumes: store
                .volumes
                .into_iter()
                .filter_map(|v| {
                    Some(Volume {
                        id: v.id?,
                        name: v.name,
                        size_gb: v.size_gb,
                        data_center: v.data_center,
                        month_usd: v.gb_month * f64::from(v.size_gb),
                        models: v.models,
                        elsewhere: v.account != store.account,
                    })
                })
                .collect(),
            unknown: seen.unknown.clone(),
            unknown_at: seen.unknown_at,
            self_stop_proven: store.self_stop_proven,
            problem,
            now,
        }
    }

    /// The connection keys of a run that is over.
    fn forget_keys(&self, run: &str) {
        let plain = !run.is_empty() && run.bytes().all(|b| b.is_ascii_alphanumeric());
        if plain {
            let _ = std::fs::remove_dir_all(self.dir.join("runs").join(run));
        }
    }

    fn forget_run(&self, run: &Run) {
        self.forget_keys(&run.id);
        match run.quote.setup.kind {
            Kind::Text => {
                let _ = self.secrets.remove(&run.model_key_name());
            }
            Kind::Image => self.pictures.forget(&run.id),
        }
    }

    fn publish(&self, app: &AppHandle) {
        let _ = app.emit(CHANGED, self.snapshot());
    }
}

fn local_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/v1")
}

struct Catalog {
    offer: Option<GpuOffer>,
    places: Vec<Place>,
    cpus: Vec<CpuOffer>,
}

fn catalog(cloud: &Runpod, choice: &GpuChoice, temporary: bool) -> Result<Catalog, ApiError> {
    let (gpus, places, cpus) = std::thread::scope(|scope| {
        let gpus = scope.spawn(|| cloud.gpus(choice.count));
        let places = scope.spawn(|| cloud.places(temporary));
        let cpus = if temporary { Ok(vec![]) } else { cloud.cpus() };
        (gpus.join(), places.join(), cpus)
    });
    let broken = |_| ApiError::Offline("the price check stopped".into());
    Ok(Catalog {
        offer: gpus
            .map_err(broken)??
            .into_iter()
            .find(|gpu| gpu.id == choice.id),
        places: places.map_err(broken)??,
        cpus: cpus?,
    })
}

impl Catalog {
    fn place(&self, id: &str) -> Result<Option<&Place>, ApiError> {
        if id.is_empty() {
            return Ok(None);
        }
        self.places
            .iter()
            .find(|place| place.id == id)
            .map(Some)
            .ok_or(ApiError::Rejected {
                status: 0,
                detail: "that data center is gone".into(),
            })
    }

    fn prices(
        &self,
        setup: &Setup,
        count: u32,
        bytes: u64,
        place: Option<&Place>,
    ) -> Result<Prices, ApiError> {
        let disk = match place {
            Some(place) => place.disk_gb_month,
            // Runpod picks the place, so allow for the dearest disk.
            None => self
                .places
                .iter()
                .map(|p| p.disk_gb_month)
                .filter(|price| price.is_finite() && *price >= 0.0)
                .reduce(f64::max)
                .ok_or_else(|| ApiError::Unclear("No disk price is available".into()))?,
        };
        Ok(Prices {
            gpu_hour: self
                .offer
                .as_ref()
                .map(|gpu| gpu.price_hour * f64::from(count)),
            disk_hour: disk * f64::from(pod::serve_disk_gb(setup, bytes)) / 730.0,
            download: place
                .and_then(|p| rules::pick_cpu(p, &self.cpus))
                .map(|cpu| {
                    let hour = cpu.price_vcpu_hour * f64::from(pod::DOWNLOAD_VCPUS);
                    (cpu.id, hour)
                }),
            volume_gb_month: place.map_or(0.0, |p| p.volume_gb_month),
        })
    }
}

/// What the parts of a card cost right now. Asked at Start and again before every pod.
fn live_prices(cloud: &Runpod, quote: &Quote) -> Result<Prices, ApiError> {
    let choice = &quote.setup.gpus[quote.gpu_index];
    let catalog = catalog(cloud, choice, quote.data_center.is_empty())?;
    let place = catalog.place(&quote.data_center)?;
    catalog.prices(&quote.setup, choice.count, quote.model_bytes, place)
}

/// The real world behind the supervisor.
struct Real {
    service: Arc<Service>,
    /// A cleanup that started on one account must never continue on another.
    account: String,
    link: Option<Arc<Link>>,
    http: ureq::Agent,
}

impl Real {
    fn cloud(&self) -> Result<Runpod, ApiError> {
        let cloud = self.service.cloud().map_err(ApiError::Unauthorized)?;
        if !self.service.shared.same_account(&self.account) {
            return Err(ApiError::Offline("The Runpod account changed.".into()));
        }
        Ok(cloud)
    }
    fn keys(&self, run: &str) -> Keys {
        Keys {
            dir: self.service.dir.join("runs").join(run),
        }
    }
    fn local(&self, path: &str) -> Option<String> {
        // Health and metrics must still work when every relay slot is busy.
        let port = self.link.as_ref()?.inner_port;
        self.http
            .get(&format!("http://127.0.0.1:{port}{path}"))
            .call()
            .ok()?
            .into_string()
            .ok()
    }
}

impl World for Real {
    fn now(&self) -> i64 {
        unix_now()
    }
    fn pods(&self) -> Result<Vec<PodView>, ApiError> {
        self.cloud()?.pods()
    }
    fn pod(&self, id: &str) -> Result<PodView, ApiError> {
        self.cloud()?.pod(id)
    }
    fn create_pod(&self, pod: &NewPod) -> Result<Created, ApiError> {
        self.cloud()?.create_pod(pod)
    }
    fn set_stop_at(&self, id: &str, at: i64) -> Result<(), ApiError> {
        self.cloud()?.set_stop_at(id, at)
    }
    fn delete_pod(&self, id: &str) -> Result<(), ApiError> {
        self.cloud()?.delete_pod(id)
    }
    fn exec(&self, id: &str, command: &[&str]) -> Result<ExecOut, ApiError> {
        self.cloud()?.exec(id, command, 15)
    }
    fn read_log(&self, id: &str, report: impl FnOnce(ExecOut) + Send + 'static) {
        let Ok(cloud) = self.cloud() else { return };
        let id = id.to_string();
        let _ = std::thread::Builder::new().spawn(move || {
            if let Ok(out) = cloud.exec(&id, pod::ASK_LOG, 15) {
                report(out);
            }
        });
    }
    fn find_queued(&self, name: &str) -> Result<Vec<QueuedView>, ApiError> {
        self.cloud()?.find_queued(name)
    }
    fn queued(&self, id: &str) -> Result<QueuedView, ApiError> {
        self.cloud()?.queued(id)
    }
    fn cancel_queued(&self, id: &str) -> Result<(), ApiError> {
        self.cloud()?.cancel_queued(id)
    }
    fn volumes(&self) -> Result<Vec<VolumeView>, ApiError> {
        self.cloud()?.volumes()
    }
    fn create_volume(&self, name: &str, gb: u32, place: &str) -> Result<VolumeView, ApiError> {
        self.cloud()?.create_volume(name, gb, place)
    }
    fn prices(&self, quote: &Quote) -> Result<Prices, ApiError> {
        live_prices(&self.cloud()?, quote)
    }
    fn public_key(&self, run: &str) -> Result<String, String> {
        self.keys(run).public()
    }
    fn model_secret(&self, run: &Run) -> Result<String, String> {
        self.service
            .secrets
            .get(&run.model_key_name())?
            .ok_or_else(|| "The model's key is missing. Start again.".into())
    }
    fn open_link(
        &mut self,
        run: &Run,
        ssh: &(String, u16, String),
        host_key: &str,
    ) -> Result<(), String> {
        self.link = None;
        let port = run.local_port.ok_or("No local port was chosen")?;
        let keys = self.keys(&run.id);
        keys.pin(&ssh.0, ssh.1, host_key)?;
        let kind = run.quote.setup.kind;
        let link = Arc::new(Link::open(&keys, &ssh.0, ssh.1, &ssh.2, port, kind)?);
        if kind == Kind::Image {
            self.service.pictures.connect(&run.id, &link);
        }
        self.link = Some(link);
        Ok(())
    }
    fn link_alive(&mut self) -> bool {
        self.link.as_ref().is_some_and(|link| link.alive())
    }
    fn close_link(&mut self) {
        self.link = None;
    }
    fn healthy(&self, run: &Run) -> bool {
        match run.quote.setup.kind {
            Kind::Text => self.local("/health").is_some(),
            Kind::Image => self.service.pictures.healthy(&run.id),
        }
    }
    fn metrics(&self, run: &Run) -> Option<rules::Metrics> {
        match run.quote.setup.kind {
            Kind::Text => self.local("/metrics").as_deref().map(rules::parse_metrics),
            Kind::Image => self.service.pictures.metrics(&run.id),
        }
    }
    fn forget_run(&self, run: &Run) {
        self.service.forget_run(run);
    }
}

pub struct RunpodHost(Result<Arc<Service>, String>);

fn testing() -> bool {
    cfg!(debug_assertions) && std::env::var_os("MONOCODE_SMOKE").is_some()
}

pub fn init(app: &AppHandle) {
    let made = open(app);
    if let Ok(service) = &made {
        supervisor::start(service, app);
    }
    app.manage(RunpodHost(made));
}

pub fn resume(app: &AppHandle) {
    if let Some(host) = app.try_state::<RunpodHost>() {
        if let Ok(service) = &host.0 {
            service.wake(true);
        }
    }
}

pub fn shutdown(app: &AppHandle) {
    if let Some(host) = app.try_state::<RunpodHost>() {
        if let Ok(service) = &host.0 {
            service.shutdown();
        }
    }
}

fn open(app: &AppHandle) -> Result<Arc<Service>, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("runpod");
    // Two copies of the app would each rent and turn off for the same list.
    let one = FileLock::require(&dir.join("app.lock"), Duration::from_secs(2));
    let one = one.map_err(|error| {
        format!("Another copy of Clupiler may be looking after Runpod. Use Runpod there, or quit it and open this one again. ({error})")
    })?;
    let shared = Shared::open(dir.join("runpod.json"))?;
    let secrets = if testing() {
        Secrets::File(dir.join("test-secrets"))
    } else {
        Secrets::Keychain("com.clupiler.runpod")
    };
    Ok(Arc::new(Service {
        dir,
        shared,
        secrets,
        key: Mutex::new(None),
        balance_reads: Mutex::new(()),
        pictures: pictures::Jobs::default(),
        seen: Mutex::new(Seen::default()),
        bell: Condvar::new(),
        clicks: Mutex::new(()),
        stops: AtomicU64::new(0),
        gone_chats: Mutex::default(),
        _one: one,
    }))
}

fn on(store: &Store) -> bool {
    !store.runs.is_empty()
}

fn recent_run(store: &Store) -> bool {
    let day_ago = unix_now() - 86_400;
    on(store)
        || store
            .past
            .iter()
            .any(|run| run.ended_at.is_none_or(|at| at > day_ago))
}

/// Start always asks again, even if the card was just made.
fn read_balance(seen: &Mutex<Seen>, cloud: &Runpod, now: i64, fresh: bool) -> Result<f64, String> {
    if let Some((usd, at)) = guard(seen).balance {
        if !fresh && (0..20).contains(&(now - at)) {
            return Ok(usd);
        }
    }
    let usd = cloud.balance().map_err(text)?;
    guard(seen).balance = Some((usd, now));
    Ok(usd)
}

/// Balance and pods that are not ours. Only while someone looks, or when asked.
fn look_around(service: &Service, engine: &Engine<Real>) {
    // Reads the key from the Keychain when this is the first use.
    let _ = service.cloud();
    let asked_with = guard(&service.key).clone();
    let balance = service.balance(false);
    let unknown = engine.unknown().map_err(|e| e.to_string());
    let mut seen = guard(&service.seen);
    // Another key may be another account. Its own look follows.
    if *guard(&service.key) != asked_with {
        return;
    }
    seen.checked_at = unix_now();
    seen.problem = balance.err();
    match unknown {
        Ok(unknown) => {
            seen.unknown = unknown;
            seen.unknown_at = seen.checked_at;
        }
        Err(why) => {
            seen.problem = Some(why);
            // The list stays on screen, but nothing may be worked out from it.
            seen.unknown_at = 0;
        }
    }
}

fn service(app: &AppHandle) -> Result<Arc<Service>, String> {
    app.state::<RunpodHost>().0.clone()
}

/// The chat is gone whatever happens here. Left over, its cards expire by themselves.
pub(crate) fn chat_deleted(app: &AppHandle, chat: &str) {
    let Some(Ok(service)) = app.try_state::<RunpodHost>().map(|host| host.0.clone()) else {
        return;
    };
    if let Err(error) = service.forget_chat(chat) {
        eprintln!("Runpod kept the cards of a deleted chat: {error}");
    }
    service.publish(app);
}

async fn blocking<T: Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(&Arc<Service>) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let service = service(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = work(&service);
        service.publish(&app);
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

fn text(error: ApiError) -> String {
    error.to_string()
}

fn short_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..8].to_string()
}

/// The first setup, as asked for. Written once.
fn first_setup() -> Setup {
    let words = |text: &str| {
        text.split_whitespace()
            .map(str::to_string)
            .collect::<Vec<_>>()
    };
    Setup {
        kind: Kind::Text,
        id: "deepseek-v4-flash".into(),
        name: "DeepSeek V4 Flash (abliterated)".into(),
        model: "prem-research/DeepSeek-V4-Flash-0731-abliterated".into(),
        revision: "457210de3a9d27d8142407cd0dac7b6ed6ad9325".into(),
        context_tokens: 131_072,
        args: words(
            "--tensor-parallel-size 2 --kv-cache-dtype fp8 --block-size 256 \
             --gpu-memory-utilization 0.95 --max-num-seqs 16 --tokenizer-mode deepseek_v4 \
             --tool-call-parser deepseek_v4 --enable-auto-tool-choice --reasoning-parser deepseek_v4",
        ),
        gpus: vec![
            GpuChoice {
                id: "NVIDIA RTX PRO 6000 Blackwell Server Edition".into(),
                count: 2,
                args: words("--attention_config.indexer_kv_dtype fp8"),
            },
            GpuChoice {
                id: "NVIDIA H200".into(),
                count: 2,
                args: vec![],
            },
        ],
        volume_gb: 250,
        temporary: false,
        max_minutes: 180,
        quiet_minutes: 20,
        limit_usd: 15.0,
    }
}

// Reads and proposals

fn seed_setups(store: &mut Store) -> Result<(), String> {
    if !store.seeded {
        store.seeded = true;
        store.install = short_id();
        store.setups.push(first_setup());
    }
    if !store.pictures_seeded {
        store.pictures_seeded = true;
        let setup = pictures::first_setup();
        if !store.setups.iter().any(|s| s.id == setup.id) {
            store.setups.push(setup);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn runpod_state(app: AppHandle) -> Result<Snapshot, String> {
    let service = service(&app)?;
    let store = service.shared.get();
    if !store.seeded || !store.pictures_seeded {
        service.shared.change(seed_setups)?;
    }
    Ok(service.snapshot())
}

#[tauri::command]
pub async fn runpod_balance(app: AppHandle) -> Result<f64, String> {
    blocking(app, |service| {
        service.cloud()?;
        // The supervisor lists the other pods. Agents work out from both how long the money lasts.
        if unix_now() - guard(&service.seen).checked_at > 60 {
            let asked = unix_now();
            service.wake(true);
            for _ in 0..40 {
                if guard(&service.seen).checked_at >= asked {
                    break;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
        service.balance(false)
    })
    .await
}

#[tauri::command]
pub async fn runpod_gpus(app: AppHandle, count: u32) -> Result<Vec<GpuOffer>, String> {
    blocking(app, move |service| {
        service.cloud()?.gpus(count.clamp(1, 8)).map_err(text)
    })
    .await
}

#[tauri::command]
pub async fn runpod_quote(
    app: AppHandle,
    setup: Setup,
    gpu_index: usize,
    chat: Option<String>,
) -> Result<Quote, String> {
    rules::check_chat(chat.as_deref())?;
    blocking(app, move |service| {
        let stops = service.stops.load(Ordering::SeqCst);
        let account = service.shared.get().account;
        let mut quote = make_quote(service, setup, gpu_index)?;
        quote.chat = chat;
        save_card(service, &quote, stops, &account)?;
        Ok(quote)
    })
    .await
}

/// `stops` and `account` are from before the prices were read.
fn save_card(service: &Service, quote: &Quote, stops: u64, account: &str) -> Result<(), String> {
    service.shared.change(|store| {
        // An agent would start from this card without a click.
        if quote.chat.is_some() && service.stops.load(Ordering::SeqCst) != stops {
            return Err("Everything was turned off meanwhile. Ask for the card again.".into());
        }
        if !store.has_key || store.account != account {
            return Err("The Runpod account changed meanwhile. Ask for the card again.".into());
        }
        if let Some(chat) = &quote.chat {
            service.check_chat_kept(chat)?;
        }
        store.put_quote(quote.clone());
        Ok(())
    })
}

fn make_quote(service: &Service, setup: Setup, gpu_index: usize) -> Result<Quote, String> {
    // Only a proposal may leave the size for us to pick.
    if setup.volume_gb == 0 {
        rules::check_setup(&Setup {
            volume_gb: 20,
            ..setup.clone()
        })?;
    } else {
        rules::check_setup(&setup)?;
    }
    let choice = rules::check_choice(&setup, gpu_index)?;
    let cloud = service.cloud()?;
    let (facts, newer) = match setup.kind {
        Kind::Image => (pictures::model(&setup)?.facts(), false),
        Kind::Text => {
            let newest = cloud.model_facts(&setup.model, "").map_err(text)?;
            if setup.revision.is_empty() || setup.revision == newest.revision {
                (newest, false)
            } else {
                // A saved setup keeps its exact version until the user makes a new one.
                (
                    cloud
                        .model_facts(&setup.model, &setup.revision)
                        .map_err(text)?,
                    true,
                )
            }
        }
    };
    let catalog = catalog(&cloud, choice, setup.temporary).map_err(text)?;
    let mut quote = cost_card(&service.shared.get(), setup, gpu_index, facts, &catalog)?;
    if newer {
        quote.warnings.push("Hugging Face has a newer version of this model. This setup keeps the one it was made with.".into());
    }
    let balance = service.balance(false)?;
    if balance < quote.estimate_usd {
        quote.warnings.push(format!(
            "Your Runpod balance is ${balance:.2}, less than the estimate."
        ));
    }
    Ok(quote)
}

fn cost_card(
    store: &Store,
    mut setup: Setup,
    gpu_index: usize,
    facts: ModelFacts,
    catalog: &Catalog,
) -> Result<Quote, String> {
    let mut warnings = Vec::new();
    if setup.revision.is_empty() {
        setup.revision = facts.revision;
    }
    if setup.volume_gb == 0 {
        // Ten percent spare, rounded up to tens of GB, and another 20 GB.
        let tens = (u128::from(facts.bytes) * 11).div_ceil(100_000_000_000);
        setup.volume_gb = u32::try_from(tens * 10 + 20).unwrap_or(u32::MAX);
    }
    rules::check_setup(&setup)?;
    let needed_gb = pod::room_for(facts.bytes);
    if !setup.temporary && setup.volume_gb < needed_gb {
        return Err(format!(
            "The model needs at least {needed_gb} GB of storage"
        ));
    }
    let choice = &setup.gpus[gpu_index];
    let offer = catalog
        .offer
        .as_ref()
        .ok_or("Runpod does not sell that GPU in its secure data centers now")?;
    if choice.count > offer.max_count {
        return Err(format!(
            "At most {} of that GPU fit in one pod",
            offer.max_count
        ));
    }
    let model = pod::model_key(&setup);
    let (own, place_id) = if setup.temporary {
        if store
            .volumes
            .iter()
            .any(|v| v.id.is_some() && v.account == store.account && v.models.contains(&model))
        {
            warnings.push(
                "This model is already on your storage. A normal run would start sooner.".into(),
            );
        }
        (None, String::new())
    } else {
        let own = store.storage_for(&model, needed_gb);
        if own.is_none() {
            no_storage_pending(store, &model)?;
        }
        let id = rules::pick_place(
            &catalog.places,
            &catalog.cpus,
            &setup.gpus,
            gpu_index,
            own.map(|v| v.data_center.as_str()),
        )?;
        (own, id)
    };
    let place = catalog.place(&place_id).map_err(text)?;
    let prices = catalog
        .prices(&setup, choice.count, facts.bytes, place)
        .map_err(text)?;
    let stock = place.map_or(offer.stock, |place| {
        place
            .gpus
            .iter()
            .find(|gpu| gpu.id == choice.id)
            .map_or(Stock::None, |gpu| gpu.stock)
    });
    let needs_download = !own.is_some_and(|v| v.models.contains(&model));
    let download_hour = if needs_download && !setup.temporary {
        prices
            .download
            .map(|(_, hour)| hour)
            .ok_or("Runpod has no small machine for the download there now")?
    } else {
        0.0
    };
    let gpu_hour = prices.gpu_hour.ok_or("Runpod no longer sells that GPU")?;
    let disk_hour = prices.disk_hour;
    let estimate_usd = rules::estimate(
        gpu_hour,
        disk_hour,
        download_hour,
        needs_download,
        facts.bytes,
        setup.max_minutes,
    );
    let download_cost = estimate_usd
        - rules::estimate(
            gpu_hour,
            disk_hour,
            0.0,
            false,
            facts.bytes,
            setup.max_minutes,
        );
    let limit_minutes = rules::limit_minutes(
        setup.limit_usd,
        gpu_hour,
        disk_hour,
        download_cost.max(0.0),
        setup.max_minutes,
    );
    let ready_minutes = rules::ready_minutes(facts.bytes, needs_download);
    // The engine rents no GPU for less than its own minimum either.
    if limit_minutes <= ready_minutes.1.max((MIN_LEFT / 60) as u32 + 1) {
        return Err(if setup.max_minutes <= limit_minutes {
            "The time is too short: it would be over before the model is ready".into()
        } else {
            "The limit is too low: it would run out before the model is ready".into()
        });
    }
    if setup.kind == Kind::Image {
        let min = pictures::model(&setup)?.memory_gb;
        if offer.memory_gb < min {
            return Err(format!(
                "This picture model needs a GPU with at least {min} GB of memory."
            ));
        }
    } else {
        let memory = u64::from(offer.memory_gb) * u64::from(choice.count) * 1_000_000_000;
        if facts.bytes > memory {
            return Err("The model is larger than the memory of those GPUs".into());
        }
        if facts.bytes as f64 > memory as f64 * 0.8 {
            warnings
                .push("Tight fit: the model fills most of the GPU memory and may not load.".into());
        }
    }
    if stock == Stock::None {
        if setup.temporary && !store.self_stop_proven {
            warnings.push("Sold out right now. You can try again later.".into());
        } else {
            warnings.push(
                "Sold out right now. You can still start and then wait in Runpod's queue.".into(),
            );
        }
    }
    if limit_minutes < setup.max_minutes {
        warnings.push(format!(
            "The limit turns it off after about {limit_minutes} minutes, before the full time."
        ));
    }
    let now = unix_now();
    Ok(Quote {
        id: uuid::Uuid::new_v4().simple().to_string(),
        chat: None,
        made_at: now,
        expires_at: now + QUOTE_LIFE,
        gpu_index,
        gpu_name: offer.name.clone(),
        gpu_memory_gb: offer.memory_gb,
        stock,
        data_center: place_id,
        model_bytes: facts.bytes,
        images: facts.images,
        volume_id: own.and_then(|v| v.id.clone()),
        needs_download,
        gpu_hour,
        disk_hour,
        download_hour,
        storage_month: own.map_or(prices.volume_gb_month * f64::from(setup.volume_gb), |v| {
            v.gb_month * f64::from(v.size_gb)
        }),
        ready_minutes,
        estimate_usd,
        limit_usd: setup.limit_usd,
        limit_minutes,
        warnings,
        setup,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bill {
    run_id: String,
    estimate_usd: f64,
    billed_usd: Option<f64>,
    note: String,
}

#[tauri::command]
pub async fn runpod_bill(app: AppHandle, run_id: Option<String>) -> Result<Bill, String> {
    blocking(app, move |service| {
        let store = service.shared.get();
        let run = match run_id {
            Some(id) => store
                .runs
                .iter()
                .chain(&store.past)
                .find(|run| run.id == id)
                .ok_or("That run is not in the list")?,
            None => store.select(None)?,
        };
        let cloud = service.cloud()?;
        let mut billed = None;
        let mut missing = 0;
        for pod in &run.pods {
            let Some(id) = &pod.id else { continue };
            let end = pod.ended_at.unwrap_or_else(unix_now);
            match cloud
                .pod_bill(id, pod.asked_at - 3600, end + 7200)
                .map_err(text)?
            {
                Some(amount) => billed = Some(billed.unwrap_or(0.0) + amount),
                None => missing += 1,
            }
        }
        Ok(Bill {
            run_id: run.id.clone(),
            estimate_usd: rules::spent(&run.pods, unix_now()),
            billed_usd: billed,
            note: if missing > 0 {
                "Runpod has not billed every pod of this run yet. Look again in an hour.".into()
            } else if run.quote.setup.temporary {
                "This run used only the GPU pod and its own disk.".into()
            } else {
                "Pods only. Storage is billed apart, every hour, until you delete it.".into()
            },
        })
    })
    .await
}

#[tauri::command]
pub async fn runpod_picture(
    app: AppHandle,
    run_id: Option<String>,
    request: pictures::Request,
    root: PathBuf,
) -> Result<pictures::Answer, String> {
    blocking(app, move |service| {
        let store = service.shared.get();
        let run = store.select(run_id.as_deref())?;
        service.pictures.submit(service, &run.id, request, &root)
    })
    .await
}

#[tauri::command]
pub async fn runpod_picture_result(
    app: AppHandle,
    run_id: Option<String>,
    job: String,
) -> Result<pictures::Answer, String> {
    blocking_quiet(app, move |service| {
        let store = service.shared.get();
        let run = store.select(run_id.as_deref())?;
        service.pictures.result(service, &run.id, &job)
    })
    .await
}

// Clicks

#[tauri::command]
pub async fn runpod_save_key(app: AppHandle, key: String) -> Result<(), String> {
    blocking(app, move |service| {
        save_key(
            service,
            &key,
            |cloud| {
                let asked = unix_now();
                let balance = cloud.balance().map_err(text)?;
                let account = cloud.account().map_err(|error| match error {
                    ApiError::Unauthorized(_) => {
                        "This key can't read which account it is for. Make one with full access."
                            .into()
                    }
                    error => text(error),
                })?;
                Ok((balance, asked, account))
            },
            dead_key,
        )
    })
    .await
}

fn save_key(
    service: &Service,
    key: &str,
    check: impl FnOnce(&Runpod) -> Result<(f64, i64, String), String>,
    dead_key: impl Fn(&str) -> bool,
) -> Result<(), String> {
    let _one = guard(&service.clicks);
    let key = key.trim().to_string();
    let plain = key.len() >= 12
        && key.len() <= 200
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'));
    if !plain {
        return Err("That does not look like a Runpod key. It starts with rpa_.".into());
    }
    let (balance, asked, account) = check(&Runpod::for_key(&key))?;
    let old = service.secrets.get(ACCOUNT_KEY)?;
    // A new key may be the only way left to turn the model off, but never trade a key
    // that works for one that may not be allowed to.
    if let Some(old) = old.as_ref().filter(|old| **old != key) {
        let store = service.shared.get();
        let needed = on(&store) || loose_until(&store).is_some();
        // One that reads but may not delete is no use either.
        let weak = store.account == account && !guard(&service.seen).refused.is_empty();
        if needed && !weak && !dead_key(old) {
            return Err("Turn all runs off first, and wait until Clupiler is done cleaning up. The key it uses now still works.".into());
        }
    }
    if service.shared.get().account != account {
        no_run(
            service,
            "That key is for another Runpod account. Turn all runs off first.",
        )?;
    }
    if service.shared.get().account != account {
        nothing_loose(service, &dead_key)?;
    }
    let _reading = guard(&service.balance_reads);
    let other = old.as_ref() != Some(&key);
    if other {
        // Revoke old grants before changing the secret, so a crash can't leave them
        // beside the replacement key.
        service.shared.change(|store| {
            store.changing_key();
            Ok(())
        })?;
    }
    service.secrets.set(ACCOUNT_KEY, &key)?;
    // Held over the change, so no snapshot shows one account with the other's balance.
    let mut seen = guard(&service.seen);
    let saved = service.shared.change(|store| {
        store.key_saved(account, other);
        Ok(())
    });
    if let Err(error) = saved {
        // Never the new account's key beside the old account's list.
        match old {
            Some(old) => service.secrets.set(ACCOUNT_KEY, &old)?,
            None => service.secrets.remove(ACCOUNT_KEY)?,
        }
        return Err(error);
    }
    *guard(&service.key) = Some(key);
    seen.refused.clear();
    seen.unknown.clear();
    seen.unknown_at = 0;
    seen.balance = Some((balance, asked));
    drop(seen);
    service.wake(true);
    Ok(())
}

/// Asking again too soon could make a second one, and both cost every month.
fn no_storage_pending(store: &Store, model: &str) -> Result<(), String> {
    let now = unix_now();
    match store.storage_pending(model, engine::UNANSWERED) {
        Some(until) if until > now => Err(format!(
            "Runpod has not said yet whether it made the storage you asked for. Try again in {} minutes.",
            (until - now) / 60 + 1
        )),
        _ => Ok(()),
    }
}

fn dead_key(key: &str) -> bool {
    let answer = Runpod::for_key(key).account();
    matches!(answer, Err(ApiError::Unauthorized(_)))
}

/// Until when a request without an answer may still bring something paid.
fn loose_until(store: &Store) -> Option<i64> {
    let now = unix_now();
    // Taken off the list only once Runpod has said that nothing is there.
    let pods = store.loose.iter().map(|l| (&l.account, l.until.max(now)));
    let volumes = store.volumes.iter().filter(|v| v.id.is_none());
    let volumes = volumes.map(|v| (&v.account, v.asked_at + engine::UNANSWERED));
    let open = pods
        .chain(volumes)
        .filter(|(account, _)| **account == store.account);
    open.map(|(_, until)| until)
        .max()
        .filter(|until| *until >= now)
}

/// The key is needed for what may still come, unless Runpod no longer takes it at all.
fn nothing_loose(service: &Service, dead_key: impl Fn(&str) -> bool) -> Result<(), String> {
    let Some(until) = loose_until(&service.shared.get()) else {
        return Ok(());
    };
    match service.secrets.get(ACCOUNT_KEY)? {
        Some(key) if !dead_key(&key) => Err(format!(
            "Runpod never answered an earlier request, so Clupiler still needs this key to remove what it may have made. Try again in {} minutes.",
            (until - unix_now()).max(0) / 60 + 2
        )),
        _ => Ok(()),
    }
}

fn no_run(service: &Service, why: &str) -> Result<(), String> {
    if on(&service.shared.get()) {
        Err(why.into())
    } else {
        Ok(())
    }
}

#[tauri::command]
pub async fn runpod_start(app: AppHandle, quote_id: String) -> Result<(), String> {
    blocking(app, move |service| {
        start(service, &quote_id, None).map(|_| ())
    })
    .await
}

#[tauri::command]
pub async fn runpod_agent_start(
    app: AppHandle,
    quote_id: String,
    chat: String,
) -> Result<StartAnswer, String> {
    blocking(app, move |service| start(service, &quote_id, Some(&chat))).await
}

fn same_model(run: &Run, quote: &Quote) -> bool {
    let setup = &run.quote.setup;
    setup.kind == quote.setup.kind && setup.model.eq_ignore_ascii_case(&quote.setup.model)
}

/// Check both before asking Runpod and again under the store lock after it answers.
fn start_card<'a>(
    store: &'a Store,
    quote_id: &str,
    chat: Option<&str>,
    now: i64,
) -> Result<&'a Quote, String> {
    rules::check_chat(chat)?;
    let quote = store
        .quotes
        .iter()
        .find(|q| q.id == quote_id && (chat.is_none() || chat == q.chat.as_deref()))
        .ok_or("That cost card is gone. Make a new one.")?;
    if quote.expires_at <= now {
        return Err("That cost card is 30 minutes old. Refresh the price.".into());
    }
    if !store.has_key {
        return Err(NO_KEY.into());
    }
    let mut replacing = None;
    for run in &store.runs {
        if same_model(run, quote) {
            // A click for the same model can take the place of a sold-out GPU.
            if chat.is_some()
                || run.phase != Phase::NoStock
                || run.stop_wanted.is_some()
                || run.pods.iter().any(|p| p.ended_at.is_none())
                || store.loose.iter().any(|l| l.run == run.id && !l.nothing)
            {
                return Err(format!("That model is already on in run {}.", run.id));
            }
            replacing = Some(run);
        } else if quote.volume_id.is_some() && run.quote.volume_id == quote.volume_id {
            return Err(format!(
                "Run {} is using that storage. Turn it off first.",
                run.id
            ));
        }
    }
    if replacing.is_none() && store.runs.len() >= store::MAX_RUNS {
        return Err(
            "Four runs are already on, including any in the queue. Turn one off first.".into(),
        );
    }
    if let Some(id) = &quote.volume_id {
        if store.volume_pending(id) {
            return Err(
                "A pod that never answered may still be using that storage. Wait for cleanup."
                    .into(),
            );
        }
    }
    if quote.gpu_index >= quote.setup.gpus.len() {
        return Err("That GPU is missing from the card. Make a new one.".into());
    }
    if !(0.50..=500.0).contains(&quote.limit_usd)
        || (quote.limit_usd * 100.0).round() / 100.0 != quote.limit_usd
        || quote.limit_usd != quote.setup.limit_usd
    {
        return Err("The spending limit on that card is invalid. Make a new one.".into());
    }
    // An unseen pod still counts after its sold-out run has moved to history.
    let released = replacing.filter(|r| !r.unseen).map_or(0., |r| r.limit_usd);
    store.check_together(released, quote.limit_usd)?;
    Ok(quote)
}

fn start(service: &Service, quote_id: &str, chat: Option<&str>) -> Result<StartAnswer, String> {
    // Before the wait for another start.
    let stops = service.stops.load(Ordering::SeqCst);
    let _one = guard(&service.clicks);
    let store = service.shared.get();
    let quote = start_card(&store, quote_id, chat, unix_now())?;
    let cloud = service.cloud()?;
    let (prices, balance, volumes, account) = std::thread::scope(|scope| {
        let prices = scope.spawn(|| live_prices(&cloud, quote));
        let balance = scope.spawn(|| service.balance(true));
        // Keychain and the store are separate writes. A crash between them must
        // never let one account's cost card spend another account's money.
        let account = scope.spawn(|| cloud.account());
        let volumes = quote
            .volume_id
            .as_ref()
            .filter(|_| !quote.setup.temporary)
            .map(|_| cloud.volumes());
        (
            prices.join(),
            balance.join(),
            volumes.transpose(),
            account.join(),
        )
    });
    let broken = |_| "The price check stopped. Try again.".to_string();
    let prices = prices.map_err(broken)?.map_err(text)?;
    let balance = balance.map_err(broken)??;
    if store.account.trim().is_empty() || account.map_err(broken)?.map_err(text)? != store.account {
        return Err("The Runpod account changed. Save your key again and make a new card.".into());
    }
    if let (Some(id), Some(there)) = (&quote.volume_id, volumes.map_err(text)?) {
        if !there.iter().any(|volume| &volume.id == id) {
            let own = store
                .volumes
                .iter()
                .find(|v| v.id.as_ref() == Some(id) && v.account == store.account);
            if own.is_some_and(|v| v.asked_at + engine::UNANSWERED > unix_now()) {
                return Err(
                    "Runpod does not show the new storage yet. Try again in a few minutes.".into(),
                );
            }
            service.shared.change(|store| {
                store.remove_volume(id);
                Ok(())
            })?;
            return Err("The storage with this model is gone from Runpod. Make a new card to download it again.".into());
        }
    }
    reserve(service, quote, chat, &prices, balance, stops)
}

/// The caller serializes starts and key changes. Do not hold the store lock while
/// asking the Keychain or checking local sockets. Other workers may need to stop.
fn reserve(
    service: &Service,
    quote: &Quote,
    chat: Option<&str>,
    prices: &Prices,
    balance: f64,
    stops: u64,
) -> Result<StartAnswer, String> {
    let mut trial = service.shared.get();
    let mut id = short_id();
    while trial.runs.iter().chain(&trial.past).any(|r| r.id == id)
        || trial.loose.iter().any(|l| l.run == id)
    {
        id = short_id();
    }
    let ports = trial
        .runs
        .iter()
        .filter_map(|r| r.local_port)
        .collect::<Vec<_>>();
    // A refusal needs neither a free socket nor a new Keychain entry. The
    // authoritative check repeats on the current store in the change below.
    let check = start_run(&mut trial, quote, chat, prices, balance, unix_now(), &id)?;
    if !check.started {
        return Ok(check);
    }
    let port = link::choose_port(&ports)?;
    let slot = store::model_key(&id);
    let text = quote.setup.kind == Kind::Text;
    if text {
        service
            .secrets
            .set(&slot, &format!("clp-{}", uuid::Uuid::new_v4().simple()))?;
    }
    let mut replaced = None;
    let answer = service.shared.change(|current| {
        if service.stops.load(Ordering::SeqCst) != stops {
            return Err(
                "Everything was turned off while this was starting. Start it again.".into(),
            );
        }
        replaced = current.runs.iter().find(|r| same_model(r, quote)).cloned();
        let answer = start_run(current, quote, chat, prices, balance, unix_now(), &id)?;
        if answer.started {
            current.live_mut(&id).ok_or("Missing new run")?.local_port = Some(port);
        }
        Ok(answer)
    });
    if answer.as_ref().is_ok_and(|answer| answer.started) {
        service.wake(false);
        if let Some(old) = replaced {
            service.forget_run(&old);
        }
    } else if text {
        let _ = service.secrets.remove(&slot);
    }
    answer
}

/// A budget refusal leaves the card in place for a click. Live checks fail the same way for both.
fn start_run(
    store: &mut Store,
    quote: &Quote,
    chat: Option<&str>,
    prices: &Prices,
    balance: f64,
    now: i64,
    id: &str,
) -> Result<StartAnswer, String> {
    if start_card(store, &quote.id, chat, now)? != quote {
        return Err("That cost card changed. Check the new card.".into());
    }
    rules::still_the_price(quote, prices)?;
    let replacing = store.runs.iter().position(|r| same_model(r, quote));
    let remaining: f64 = store
        .runs
        .iter()
        .filter(|r| !same_model(r, quote))
        .map(|r| (r.limit_usd - rules::spent(&r.pods, now)).max(0.0))
        .sum();
    if !balance.is_finite() || balance < quote.gpu_hour + remaining {
        return Err(format!(
            "Your Runpod balance is ${balance:.2}. Other runs may still spend ${remaining:.2}. Runpod wants at least one hour of the GPU (${:.2}).",
            quote.gpu_hour
        ));
    }
    if !quote.setup.temporary && quote.volume_id.is_none() {
        let model = pod::model_key(&quote.setup);
        no_storage_pending(store, &model)?;
        if store
            .storage_for(&model, pod::room_for(quote.model_bytes))
            .is_some()
        {
            return Err(
                "There is storage for this model by now. Refresh the price to use it.".into(),
            );
        }
    }
    let mut run = Run::new(id.into(), quote.clone(), now);
    run.self_stop_proven = store.self_stop_proven;
    if chat.is_some() {
        let kept = quote.volume_id.as_ref().is_some_and(|id| {
            store
                .volumes
                .iter()
                .any(|v| v.account == store.account && v.id.as_ref() == Some(id))
        });
        let why = budget_refusal(store, quote.limit_usd)?.or_else(|| {
            (!quote.setup.temporary && !kept).then(|| {
                format!(
                    "Keeping the model costs ${:.2} a month, so that needs a click.",
                    quote.storage_month
                )
            })
        });
        if let Some(why) = why {
            return Ok(StartAnswer {
                started: false,
                run_id: None,
                why: Some(why),
            });
        }
        run.agent_usd = run.limit_usd;
        run.budget_id = Some(store.budget.as_ref().ok_or("No budget is set.")?.id.clone());
    }
    if let Some(at) = replacing {
        let mut old = store.runs.remove(at);
        old.set_phase(Phase::Stopped, now);
        old.stop_reason = Some(StopReason::User);
        old.ended_at = Some(now);
        old.spent_usd = rules::spent(&old.pods, now);
        store.archive(old)?;
    }
    store.quotes.retain(|q| q.id != quote.id);
    let id = run.id.clone();
    run.started_by_budget = chat.is_some();
    store.runs.push(run);
    Ok(StartAnswer {
        started: true,
        run_id: Some(id),
        why: None,
    })
}

fn budget_refusal(store: &Store, needed: f64) -> Result<Option<String>, String> {
    let Some(view) = store.budget_view()? else {
        return Ok(Some("No budget is set.".into()));
    };
    Ok((needed > view.left_usd).then(|| {
        format!(
            "This needs ${needed:.2} and the budget has ${:.2} left.",
            view.left_usd
        )
    }))
}

/// Changes the current run under the lock, then tells the supervisor.
fn with_run(
    service: &Service,
    run_id: &str,
    edit: impl FnOnce(&mut Run, bool) -> Result<(), String>,
) -> Result<(), String> {
    service.shared.change(|store| {
        let run = store.live_mut(run_id).ok_or("That run is already over")?;
        edit(run, run.self_stop_proven)
    })?;
    service.wake(false);
    Ok(())
}

#[tauri::command]
pub async fn runpod_queue(app: AppHandle, run_id: String) -> Result<(), String> {
    blocking(app, move |service| {
        let _one = guard(&service.clicks);
        let install = service.shared.get().install;
        with_run(service, &run_id, |run, proven| {
            if run.phase != Phase::NoStock {
                return Err("The queue is only for a GPU that is sold out".into());
            }
            if !proven {
                return Err("This account has not shown yet that a pod can turn itself off, so the queue is not safe to use.".into());
            }
            let now = unix_now();
            let attempt = run.pods.len() as u32 + 1;
            run.queued_name = Some(format!(
                "{}-q{}",
                rules::pod_name(&install, &run.id, PodKind::Gpu, attempt),
                now % 100_000
            ));
            run.queued_id = None;
            run.queue_asked = None;
            run.set_phase(Phase::Queued, now);
            run.note = None;
            run.end_by = now + QUEUE_WAIT;
            Ok(())
        })
    })
    .await
}

#[tauri::command]
pub async fn runpod_retry_gpu(app: AppHandle, run_id: String) -> Result<(), String> {
    blocking(app, move |service| {
        let _one = guard(&service.clicks);
        with_run(service, &run_id, |run, _| {
            if run.phase != Phase::NoStock {
                return Err("There is nothing to try again".into());
            }
            let now = unix_now();
            run.set_phase(Phase::WaitingGpu, now);
            // Nothing was on while it waited. The spending limit stays as it was.
            run.end_by = now + i64::from(run.quote.setup.max_minutes) * 60;
            run.note = None;
            Ok(())
        })
    })
    .await
}

#[tauri::command]
pub async fn runpod_stop(app: AppHandle, run_id: Option<String>) -> Result<(), String> {
    blocking(app, move |service| stop(service, run_id.as_deref())).await
}

fn stop(service: &Service, run_id: Option<&str>) -> Result<(), String> {
    service.shared.hold(|store| {
        let id = store.select(run_id)?.id.clone();
        store
            .live_mut(&id)
            .ok_or("That run is already over")?
            .stop_wanted
            .get_or_insert(StopReason::User);
        Ok(())
    })?;
    service.wake(false);
    Ok(())
}

#[tauri::command]
pub async fn runpod_stop_all(app: AppHandle) -> Result<(), String> {
    blocking(app, |service| stop_all(service)).await
}

fn stop_all(service: &Service) -> Result<(), String> {
    // No network or per-pod fallible work here. Even on a full disk every
    // worker sees its request, and retries until its own stop is confirmed.
    service.shared.hold(|store| {
        service.stops.fetch_add(1, Ordering::SeqCst);
        for run in &mut store.runs {
            run.stop_wanted.get_or_insert(StopReason::User);
        }
        Ok(())
    })?;
    service.wake(false);
    Ok(())
}

#[tauri::command]
pub async fn runpod_agent_ask(
    app: AppHandle,
    chat: String,
    kind: AskKind,
    amount_usd: Option<f64>,
    volume_id: Option<String>,
) -> Result<ExtendAnswer, String> {
    blocking(app, move |service| {
        agent_ask(
            service,
            &chat,
            kind,
            amount_usd,
            volume_id.as_deref(),
            unix_now,
        )
    })
    .await
}

fn agent_ask(
    service: &Service,
    chat: &str,
    kind: AskKind,
    amount_usd: Option<f64>,
    volume_id: Option<&str>,
    now: impl Fn() -> i64,
) -> Result<ExtendAnswer, String> {
    // Spending less never waits for a start that is checking prices, or for the Keychain.
    // The start checks the budget and the limit again before it rents.
    let less = match (kind, amount_usd) {
        (AskKind::Budget, Some(amount)) => amount == 0.0,
        (AskKind::Together, Some(amount)) => amount <= service.shared.get().together_usd,
        _ => false,
    };
    let _one = (!less).then(|| guard(&service.clicks));
    if !less && kind != AskKind::Key {
        service.saved_cloud()?;
    }
    service.shared.change(|store| {
        // Spending less counts even from a chat that was just deleted.
        if !less {
            service.check_chat_kept(chat)?;
        }
        store.agent_ask(chat, kind, amount_usd, volume_id, now())
    })
}

#[tauri::command]
pub async fn runpod_agent_extend(
    app: AppHandle,
    run_id: Option<String>,
    add_minutes: u32,
    limit_usd: Option<f64>,
    chat: String,
) -> Result<ExtendAnswer, String> {
    blocking(app, move |service| {
        let answer = service.shared.change(|store| {
            let run = store.select(run_id.as_deref())?;
            let id = run.id.clone();
            let limit = limit_usd.unwrap_or(run.limit_usd);
            service.check_chat_kept(&chat)?;
            extend(store, &id, add_minutes, limit, Some(&chat), unix_now())
        })?;
        if answer.done {
            service.wake(false);
        }
        Ok(answer)
    })
    .await
}

/// A click (including Yes on an ask) never changes the part the budget pays for.
fn extend(
    store: &mut Store,
    run_id: &str,
    add_minutes: u32,
    limit_usd: f64,
    chat: Option<&str>,
    now: i64,
) -> Result<ExtendAnswer, String> {
    rules::check_chat(chat)?;
    let run = store.live(run_id).ok_or("That run is already over")?;
    let (end_by, limit) = rules::apply_extend(run, add_minutes, limit_usd, now)?;
    if limit > run.limit_usd {
        store.check_together(run.limit_usd, limit)?;
    }
    let grant = if let Some(chat) = chat {
        let (raise, granted) = rules::agent_raise(run, limit)?;
        let budget_id = store.budget.as_ref().map(|b| &b.id);
        let why = budget_refusal(store, raise)?.or_else(|| {
            if run.budget_id.is_some() && run.budget_id.as_ref() != budget_id {
                Some("This run used another budget, so that needs a click.".into())
            } else if raise == 0.0
                && (run.budget_id.as_ref() != budget_id || !run.started_by_budget)
            {
                Some("This budget didn't start the run, so more time needs a click.".into())
            } else {
                None
            }
        });
        store
            .asks
            .retain(|ask| ask.kind != AskKind::Extend || ask.run_id != run_id);
        if let Some(why) = why {
            let id = uuid::Uuid::new_v4().simple().to_string();
            store.put_ask(Ask {
                id: id.clone(),
                chat: chat.into(),
                kind: AskKind::Extend,
                made_at: now,
                expires_at: now + QUOTE_LIFE,
                run_id: run_id.into(),
                add_minutes,
                limit_usd: limit,
                volume: None,
            });
            return Ok(ExtendAnswer {
                done: false,
                ask_id: Some(id),
                why: Some(why),
            });
        }
        Some((granted, budget_id.ok_or("No budget is set.")?.clone()))
    } else {
        None
    };
    let run = store.live_mut(run_id).ok_or("That run is already over")?;
    if let Some((agent_usd, budget_id)) = grant {
        run.agent_usd = agent_usd;
        run.budget_id = Some(budget_id);
    }
    run.end_by = end_by;
    run.limit_usd = limit;
    Ok(ExtendAnswer {
        done: true,
        ask_id: None,
        why: None,
    })
}

fn answer_ask(store: &mut Store, ask_id: &str, yes: bool, now: i64) -> Result<(), String> {
    let ask = store.ask(ask_id, now)?.clone();
    if yes {
        match ask.kind {
            AskKind::Extend => {
                extend(
                    store,
                    &ask.run_id,
                    ask.add_minutes,
                    ask.limit_usd,
                    None,
                    now,
                )?;
            }
            AskKind::Budget => store.set_budget(ask.limit_usd, now)?,
            AskKind::Together => {
                if !store.has_key {
                    return Err(NO_KEY.into());
                }
                store.set_together(ask.limit_usd)?;
            }
            AskKind::Key => return Err("Enter the key in the card's field.".into()),
            AskKind::Delete | AskKind::Forget => {
                return Err("That request needs the account action.".into())
            }
        }
    }
    store.asks.retain(|ask| ask.id != ask_id);
    Ok(())
}

fn answer(
    service: &Service,
    ask_id: &str,
    yes: bool,
    now: impl Fn() -> i64,
    key_account: impl FnOnce(&Runpod) -> Result<String, String>,
    delete_volume: impl FnOnce(&str) -> Result<(), String>,
    dead_key: impl Fn(&str) -> bool,
) -> Result<(), String> {
    let _one = guard(&service.clicks);
    let clicked_at = now();
    let store = service.shared.get();
    let ask = store.ask(ask_id, clicked_at)?.clone();
    if !yes || !matches!(ask.kind, AskKind::Delete | AskKind::Forget) {
        if yes
            && matches!(
                ask.kind,
                AskKind::Extend | AskKind::Budget | AskKind::Together
            )
            && (!store.has_key || key_account(&service.saved_cloud()?)? != store.account)
        {
            return Err("The saved key is for another Runpod account. Save the key again.".into());
        }
        service
            .shared
            .change(|store| answer_ask(store, ask_id, yes, now()))?;
    } else if ask.kind == AskKind::Delete {
        let volume = ask
            .volume
            .as_ref()
            .ok_or("That storage card is incomplete. Ask again.")?;
        store.check_delete(volume)?;
        delete_volume(&volume.id)?;
        service.shared.change(|current| {
            if current.account != store.account {
                return Err("The Runpod account changed. Ask again.".into());
            }
            current.remove_volume(&volume.id);
            Ok(())
        })?;
    } else {
        store.check_forget()?;
        nothing_loose(service, dead_key)?;
        let _reading = guard(&service.balance_reads);
        service.shared.get().ask(ask_id, now())?;
        let old = service.secrets.get(ACCOUNT_KEY)?;
        service.secrets.remove(ACCOUNT_KEY)?;
        let mut seen = guard(&service.seen);
        let saved = service.shared.change(|current| {
            if current.account != store.account || current.ask(ask_id, now())? != &ask {
                return Err("The Runpod account or card changed. Ask again.".into());
            }
            current.check_forget()?;
            current.change_account(None);
            Ok(())
        });
        if let Err(error) = saved {
            if let Some(old) = old {
                service.secrets.set(ACCOUNT_KEY, &old)?;
            }
            return Err(error);
        }
        *guard(&service.key) = None;
        seen.balance = None;
        seen.unknown.clear();
        seen.unknown_at = 0;
        seen.problem = None;
    }
    if yes {
        service.wake(false);
    }
    Ok(())
}

fn delete_asked_volume(
    service: &Service,
    cloud: &Runpod,
    ask_id: &str,
    volume_id: &str,
    now: impl Fn() -> i64,
) -> Result<(), String> {
    let account = service.shared.get().account;
    if cloud.account().map_err(text)? != account {
        return Err("That key is for another Runpod account. Save the key again.".into());
    }
    let store = service.shared.get();
    let volume = store
        .ask(ask_id, now())?
        .volume
        .as_ref()
        .filter(|volume| volume.id == volume_id)
        .ok_or("That storage card changed. Ask again.")?;
    store.check_delete(volume)?;
    cloud.delete_volume(volume_id).map_err(text)
}

#[tauri::command]
pub async fn runpod_answer_ask(app: AppHandle, ask_id: String, yes: bool) -> Result<(), String> {
    blocking(app, move |service| {
        answer(
            service,
            &ask_id,
            yes,
            unix_now,
            |cloud| cloud.account().map_err(text),
            |id| delete_asked_volume(service, &service.saved_cloud()?, &ask_id, id, unix_now),
            dead_key,
        )
    })
    .await
}

/// A chat hears once that its GPU is ready, or how it ended if it was never told that. Not about
/// something from days ago.
fn to_tell<'a>(store: &'a mut Store, run_id: &str, now: i64) -> Option<&'a mut Run> {
    let mut runs = store.runs.iter_mut().chain(&mut store.past);
    runs.find(|run| run.id == run_id).filter(|run| {
        let due = run.phase == Phase::Ready
            || (run.phase.over() && run.ended_at.is_none_or(|at| at + 86_400 > now));
        due && !run.told && run.chat.is_some()
    })
}

/// The chat has the message. That also counts when the GPU is turning off by now.
fn told(store: &mut Store, run_id: &str) -> bool {
    let mut runs = store.runs.iter_mut().chain(&mut store.past);
    runs.find(|run| run.id == run_id && run.chat.is_some() && !run.told)
        .map(|run| run.told = true)
        .is_some()
}

/// One window at a time. If it closes before the chat has the message, another one may after a minute.
fn claim_telling(
    telling: &mut HashMap<String, (String, i64)>,
    run_id: &str,
    window: &str,
    now: i64,
) -> bool {
    telling.retain(|_, (_, until)| *until > now);
    if telling
        .get(run_id)
        .is_some_and(|(owner, _)| owner != window)
    {
        return false;
    }
    telling.insert(run_id.into(), (window.into(), now + 60));
    true
}

#[tauri::command]
pub async fn runpod_told(
    app: AppHandle,
    window: tauri::WebviewWindow,
    run_id: String,
    done: bool,
) -> Result<bool, String> {
    blocking_quiet(app.clone(), move |service| {
        let now = unix_now();
        if !done {
            let mut seen = guard(&service.seen);
            return Ok(to_tell(&mut service.shared.get(), &run_id, now).is_some()
                && claim_telling(&mut seen.telling, &run_id, window.label(), now));
        }
        let first = service.shared.change(|store| Ok(told(store, &run_id)))?;
        if first {
            service.publish(&app);
        }
        Ok(first)
    })
    .await
}

#[tauri::command]
pub async fn runpod_drop_quote(app: AppHandle, quote_id: String) -> Result<(), String> {
    blocking(app, move |service| {
        service.shared.change(|store| {
            store.quotes.retain(|q| q.id != quote_id);
            Ok(())
        })
    })
    .await
}

#[tauri::command]
pub async fn runpod_refresh(app: AppHandle) -> Result<(), String> {
    service(&app)?.wake(true);
    Ok(())
}

#[tauri::command]
pub async fn runpod_watch(
    app: AppHandle,
    window: tauri::Window,
    run_id: Option<String>,
    on: bool,
) -> Result<(), String> {
    let service = service(&app)?;
    let watch = (window.label().to_string(), run_id);
    let mut seen = guard(&service.seen);
    if on {
        if let Some(id) = watch.1.as_deref() {
            service.shared.get().select(Some(id))?;
        }
        seen.watchers.insert(watch);
    } else {
        seen.watchers.remove(&watch);
    }
    drop(seen);
    if on {
        service.wake(false);
    }
    Ok(())
}

/// A chat sent work to this model. Merely showing it in a menu isn't use.
#[tauri::command]
pub async fn runpod_chat_use(app: AppHandle, run_id: String) -> Result<(), String> {
    blocking(app, move |service| chat_use(service, &run_id)).await
}

fn chat_use(service: &Service, id: &str) -> Result<(), String> {
    with_run(service, id, |run, _| {
        if !chat_ready(run) {
            return Err("That chat model isn't ready.".into());
        }
        run.last_active = unix_now();
        Ok(())
    })
}

fn chat_ready(run: &Run) -> bool {
    run.phase == Phase::Ready && run.stop_wanted.is_none() && run.quote.setup.kind == Kind::Text
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    id: String,
    name: String,
    run_id: String,
    url: String,
    key: String,
    model: String,
    images: bool,
    context_tokens: u32,
    mine: bool,
}

/// Each ready text run has its own OpenCode provider and one window updating it.
#[tauri::command]
pub async fn runpod_endpoint(
    app: AppHandle,
    window: tauri::Window,
    run_id: String,
) -> Result<Option<Endpoint>, String> {
    let label = window.label().to_string();
    let open: Vec<String> = app.webview_windows().into_keys().collect();
    blocking_quiet(app, move |service| {
        endpoint(service, &run_id, &label, &open)
    })
    .await
}

/// By model, not by run: a chat goes on with the same model when it is rented again.
/// The same model can't be on twice. The short hash keeps "a-b/c" apart from "a/b-c".
fn provider_id(model: &str) -> String {
    let model = model.to_ascii_lowercase();
    let name: String = model
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let hash = Sha256::digest(model.as_bytes());
    format!("clupiler-runpod-{name}-{:02x}{:02x}", hash[0], hash[1])
}

/// OpenCode lists a model by the last part of its name only, so the owner goes
/// here when two models that are on share it.
fn provider_name(run: &Run, runs: &[Run]) -> String {
    let short = |run: &Run| pod::served_name(&run.quote.setup).to_ascii_lowercase();
    let twin = runs
        .iter()
        .any(|other| other.id != run.id && short(other) == short(run));
    match run.quote.setup.model.split_once('/') {
        Some((owner, _)) if twin => format!("Runpod ({owner})"),
        _ => "Runpod".into(),
    }
}

fn endpoint(
    service: &Service,
    id: &str,
    label: &str,
    open: &[String],
) -> Result<Option<Endpoint>, String> {
    let store = service.shared.get();
    let Some(run) = store.live(id).filter(|run| chat_ready(run)) else {
        return Ok(None);
    };
    let port = run.local_port.ok_or("No local port was chosen")?;
    let mine = {
        let mut seen = guard(&service.seen);
        let owner = seen
            .menu_owner
            .entry(id.into())
            .or_insert_with(|| label.into());
        if !open.contains(owner) {
            *owner = label.into();
        }
        owner == label
    };
    let key = if mine {
        service
            .secrets
            .get(&run.model_key_name())?
            .ok_or("The model's key is missing")?
    } else {
        String::new()
    };
    if !service.shared.get().live(id).is_some_and(chat_ready) {
        return Ok(None);
    }
    Ok(Some(Endpoint {
        id: provider_id(&run.quote.setup.model),
        name: provider_name(run, &store.runs),
        run_id: id.into(),
        url: local_url(port),
        key,
        model: pod::served_name(&run.quote.setup),
        images: pod::accepts_images(&run.quote),
        context_tokens: run.quote.setup.context_tokens,
        mine,
    }))
}

/// As `blocking`, without telling every window that something changed.
async fn blocking_quiet<T: Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(&Arc<Service>) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let service = service(&app)?;
    tauri::async_runtime::spawn_blocking(move || work(&service))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn card_inputs() -> (Setup, ModelFacts, Catalog) {
        let mut setup = first_setup();
        setup.volume_gb = 0;
        let facts = ModelFacts {
            repo: setup.model.clone(),
            revision: setup.revision.clone(),
            bytes: 100_000_000_000,
            files: 20,
            images: false,
            license: None,
        };
        let gpu = setup.gpus[0].id.clone();
        let place = Place {
            id: "A".into(),
            name: "A".into(),
            volumes: true,
            volume_gb_month: 0.07,
            disk_gb_month: 0.10,
            gpus: vec![PlaceStock {
                id: gpu.clone(),
                stock: Stock::Low,
            }],
            cpus: vec![PlaceStock {
                id: "cpu".into(),
                stock: Stock::High,
            }],
        };
        let catalog = Catalog {
            offer: Some(GpuOffer {
                id: gpu,
                name: "GPU".into(),
                memory_gb: 96,
                max_count: 2,
                price_hour: 1.0,
                stock: Stock::High,
                data_centers: vec![],
            }),
            places: vec![
                Place {
                    id: "B".into(),
                    volumes: false,
                    disk_gb_month: 0.20,
                    ..place.clone()
                },
                place,
            ],
            cpus: vec![CpuOffer {
                id: "cpu".into(),
                name: "CPU".into(),
                price_vcpu_hour: 0.05,
                max_disk_gb_per_vcpu: 5.0,
            }],
        };
        (setup, facts, catalog)
    }

    #[test]
    fn the_picture_setup_is_added_once_even_to_an_old_store() {
        let mut store: Store = serde_json::from_value(serde_json::json!({
            "install": "mac", "seeded": true, "setups": []
        }))
        .unwrap();
        seed_setups(&mut store).unwrap();
        assert_eq!(store.install, "mac");
        assert_eq!(store.setups, [pictures::first_setup()]);
        store.setups.clear();
        let mut store: Store =
            serde_json::from_value(serde_json::to_value(store).unwrap()).unwrap();
        seed_setups(&mut store).unwrap();
        assert!(store.setups.is_empty());
        let mut fresh = Store::default();
        seed_setups(&mut fresh).unwrap();
        seed_setups(&mut fresh).unwrap();
        assert_eq!(fresh.setups, [first_setup(), pictures::first_setup()]);
    }

    #[test]
    fn picture_cards_use_the_three_pinned_sizes_and_the_listed_gpu_minimum() {
        let setup = pictures::first_setup();
        let facts = pictures::model(&setup).unwrap().facts();
        assert_eq!((facts.files, facts.bytes), (3, 20_690_152_836));
        let (_, _, mut catalog) = card_inputs();
        let gpu = catalog.offer.as_mut().unwrap();
        gpu.id = setup.gpus[0].id.clone();
        gpu.memory_gb = 16;
        let card = cost_card(&Store::default(), setup.clone(), 0, facts.clone(), &catalog).unwrap();
        assert_eq!(card.model_bytes, facts.bytes);
        assert_eq!(card.ready_minutes, rules::ready_minutes(facts.bytes, true));
        assert_eq!(card.disk_hour, 42.0 * 0.2 / 730.0);
        assert!(card.warnings.is_empty());
        assert!(!card.images && !pod::accepts_images(&card));
        catalog.offer.as_mut().unwrap().memory_gb = 15;
        assert!(cost_card(&Store::default(), setup, 0, facts, &catalog)
            .unwrap_err()
            .contains("16 GB"));
    }

    #[test]
    fn cards_replace_by_chat_or_page_then_expire_or_fall_off_oldest_first() {
        let (setup, facts, catalog) = card_inputs();
        let mut store = Store::default();
        let card = cost_card(&store, setup, 0, facts, &catalog).unwrap();
        let now = card.made_at;
        for (chat, id) in [
            (None, "page"),
            (Some("chat"), "one"),
            (None, "page2"),
            (Some("chat"), "two"),
        ] {
            store.put_quote(Quote {
                id: id.into(),
                chat: chat.map(String::from),
                ..card.clone()
            });
        }
        assert_eq!(
            store.quotes.iter().map(|q| &q.id).collect::<Vec<_>>(),
            ["page2", "two"]
        );
        for i in 0..7 {
            store.put_quote(Quote {
                id: i.to_string(),
                chat: Some(i.to_string()),
                made_at: now + 1,
                expires_at: now + 1801,
                ..card.clone()
            });
        }
        store.prune(now);
        assert_eq!(store.quotes.len(), 8);
        assert_eq!(store.quotes[0].id, "two");
        store.prune(now + 1800);
        assert_eq!(store.quotes.len(), 7);
        store.prune(now + 1801);
        assert!(store.quotes.is_empty());
    }

    #[test]
    fn a_budget_needs_a_key_an_account_and_whole_cents() {
        let mut store = Store::default();
        assert!(store.set_budget(10.0, 0).is_err());
        store.has_key = true;
        assert!(store.set_budget(10.0, 0).is_err());
        store.change_account(Some("account".into()));
        for invalid in [0.99, 1.00001, 1.234, 500.01, f64::NAN, f64::INFINITY, -1.0] {
            assert!(store.set_budget(invalid, 0).is_err());
            assert!(store.budget.is_none());
        }
        for amount in [1.0, 1.01, 1.13, 4.10, 500.0] {
            store.set_budget(amount, 5).unwrap();
            assert_eq!(store.budget_view().unwrap().unwrap().left_usd, amount);
        }
        store.change_account(None);
        assert!(store.set_budget(10.0, 0).is_err());
    }

    pub(super) fn test_service(dir: &std::path::Path) -> Service {
        let dir = dir.to_path_buf();
        Service {
            shared: Shared::open(dir.join("runpod.json")).unwrap(),
            secrets: Secrets::File(dir.join("secrets")),
            _one: FileLock::require(&dir.join("app.lock"), Duration::from_secs(1)).unwrap(),
            key: Mutex::default(),
            balance_reads: Mutex::default(),
            pictures: pictures::Jobs::default(),
            seen: Mutex::default(),
            bell: Condvar::new(),
            clicks: Mutex::default(),
            stops: AtomicU64::default(),
            gone_chats: Mutex::default(),
            dir,
        }
    }

    #[test]
    fn snapshots_show_only_live_cards_and_the_budget_totals_and_a_new_account_clears_them() {
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(dir.path());
        let (setup, facts, catalog) = card_inputs();
        let quote = cost_card(&Store::default(), setup, 0, facts, &catalog).unwrap();
        let now = quote.made_at;
        service
            .shared
            .change(|store| {
                store.change_account(Some("mine".into()));
                store.set_budget(2.0, now)?;
                store.runs.push(Run::new("run".into(), quote.clone(), now));
                store.put_quote(quote);
                extend(store, "run", 1, 18.0, Some("chat"), now)?;
                store.change_account(Some("mine".into()));
                Ok(())
            })
            .unwrap();
        let value = serde_json::to_value(service.snapshot()).unwrap();
        assert!(value.get("quote").is_none());
        assert_eq!(value["quotes"][0]["expiresAt"], now + 1800);
        assert_eq!(value["asks"][0]["runId"], "run");
        assert_eq!(value["asks"][0]["addMinutes"], 1);
        assert_eq!(value["asks"][0]["limitUsd"], 18.0);
        assert!(value.get("run").is_none());
        assert_eq!(value["runs"][0]["agentUsd"], 0.0);
        assert_eq!(value["runs"][0]["told"], false);
        assert_eq!(
            value["together"],
            serde_json::json!({"limitUsd":40.0, "usedUsd":15.0,"leftUsd":25.0})
        );
        assert_eq!(
            value["budget"],
            serde_json::json!({
                "amountUsd": 2.0, "usedUsd": 0.0, "leftUsd": 2.0, "setAt": now
            })
        );
        for account in [None, Some("another".into())] {
            let mut store = service.shared.get();
            store.change_account(account);
            assert!(store.quotes.is_empty() && store.asks.is_empty() && store.budget.is_none());
        }
    }

    #[test]
    fn a_temporary_card_charges_the_full_time_on_the_gpu_and_the_dearest_disk() {
        let (mut setup, facts, mut catalog) = card_inputs();
        setup.temporary = true;
        catalog.cpus.clear();
        let card = cost_card(&Store::default(), setup.clone(), 0, facts.clone(), &catalog).unwrap();
        assert_eq!(card.expires_at - card.made_at, 30 * 60);
        assert_eq!(card.setup.volume_gb, 130);
        assert!(card.data_center.is_empty());
        assert_eq!(card.stock, Stock::High);
        assert_eq!(card.volume_id, None);
        assert!(card.needs_download);
        assert_eq!((card.storage_month, card.download_hour), (0.0, 0.0));
        assert_eq!(card.ready_minutes, rules::ready_minutes(facts.bytes, true));
        assert_eq!(card.disk_hour, 145.0 * 0.2 / 730.0);
        assert_eq!(card.estimate_usd, 6.12);
        setup.volume_gb = 10;
        let small =
            cost_card(&Store::default(), setup.clone(), 0, facts.clone(), &catalog).unwrap();
        assert_eq!(small.disk_hour, card.disk_hour);
        setup.max_minutes = card.ready_minutes.1;
        let err =
            cost_card(&Store::default(), setup.clone(), 0, facts.clone(), &catalog).unwrap_err();
        assert!(err.contains("time is too short"));
        setup.max_minutes = 180;
        setup.limit_usd = 0.9;
        let err = cost_card(&Store::default(), setup, 0, facts, &catalog).unwrap_err();
        assert!(err.contains("limit is too low"));
    }

    #[test]
    fn a_sold_out_temporary_card_only_offers_the_queue_after_proof() {
        let (mut setup, facts, mut catalog) = card_inputs();
        setup.temporary = true;
        catalog.offer.as_mut().unwrap().stock = Stock::None;
        let mut store = Store::default();
        let card = cost_card(&store, setup.clone(), 0, facts.clone(), &catalog).unwrap();
        assert!(card.warnings.iter().any(|w| w.contains("Sold out")));
        assert!(!card.warnings.iter().any(|w| w.contains("queue")));
        store.self_stop_proven = true;
        let card = cost_card(&store, setup, 0, facts, &catalog).unwrap();
        assert!(card.warnings.iter().any(|w| w.contains("queue")));
    }

    #[test]
    fn no_disk_prices_cannot_mean_a_free_temporary_disk() {
        let (mut setup, facts, mut catalog) = card_inputs();
        setup.temporary = true;
        catalog.places.clear();
        let err = cost_card(&Store::default(), setup, 0, facts, &catalog).unwrap_err();
        assert!(err.contains("disk price"));
    }

    #[test]
    fn only_a_proposal_can_leave_the_volume_size_open() {
        let (setup, mut facts, catalog) = card_inputs();
        assert!(rules::check_setup(&setup).is_err());
        for (bytes, size) in [(0, 20), (100_000_000_000, 130), (100_000_000_001, 140)] {
            facts.bytes = bytes;
            let card =
                cost_card(&Store::default(), setup.clone(), 0, facts.clone(), &catalog).unwrap();
            assert_eq!(card.setup.volume_gb, size);
            rules::check_setup(&card.setup).unwrap();
            assert_eq!(card.stock, Stock::Low);
            assert_eq!(card.disk_hour, 40.0 * 0.1 / 730.0);
            assert_eq!(card.download_hour, 0.2);
            assert_eq!(card.storage_month, f64::from(size) * 0.07);
        }
    }

    #[test]
    fn a_temporary_card_ignores_pending_storage_and_warns_only_for_our_exact_model() {
        let (mut setup, facts, catalog) = card_inputs();
        setup.temporary = true;
        let model = pod::model_key(&setup);
        let mut store = Store::default();
        store.volumes.push(store::OwnVolume {
            id: None,
            name: "storage".into(),
            size_gb: 130,
            data_center: "A".into(),
            gb_month: 0.07,
            models: vec![],
            made_for: model.clone(),
            account: store.account.clone(),
            asked_at: unix_now(),
        });
        let card =
            |store: &Store| cost_card(store, setup.clone(), 0, facts.clone(), &catalog).unwrap();
        assert!(card(&store).warnings.is_empty());
        store.volumes[0].id = Some("vol".into());
        store.volumes[0]
            .models
            .push(format!("{}@older", setup.model));
        assert!(card(&store).warnings.is_empty());
        store.volumes[0].models.push(model);
        let warned = card(&store);
        assert_eq!(
            warned.warnings,
            ["This model is already on your storage. A normal run would start sooner."]
        );
        assert_eq!(warned.volume_id, None);
        assert!(warned.needs_download);
        store.account = "another".into();
        assert!(card(&store).warnings.is_empty());
    }

    #[test]
    fn all_pods_have_valid_bash_and_can_install_the_downloader_if_missing() {
        let download = pod::download_command();
        let serve = pod::serve_command();
        let comfy = pod::comfy_command();
        for command in [&download, &serve, &comfy] {
            let result = std::process::Command::new("bash")
                .arg("-n")
                .args(&command[1..])
                .status()
                .unwrap();
            assert!(result.success());
            assert!(command[2].contains("snapshot_download("));
            assert!(command[2].contains("allow_patterns=allowed"));
            assert!(command[2].contains("pip install --break-system-packages"));
            assert!(command[2].contains("huggingface_hub==2.9.0"));
            assert!(
                command[2].find("tell(state=\"downloading\"").unwrap()
                    < command[2].find("files = wanted_files()").unwrap()
            );
        }
        let order = [
            "lease.py guard",
            "CL_FETCH",
            "lease.py prove",
            "connect &",
            "if ! fetch",
            "$CL_DIR/.complete",
        ];
        for script in [&serve[2], &comfy[2]] {
            for pair in order.windows(2) {
                assert!(script.find(pair[0]).unwrap() < script.find(pair[1]).unwrap());
            }
            assert!(script.contains("PermitOpen 127.0.0.1:8000"));
        }
        assert!(serve[2].contains("HF_HUB_OFFLINE=\"1\""));
        assert!(comfy[2].contains("--disable-all-custom-nodes --disable-api-nodes"));
        assert!(comfy[2].contains("unset RUNPOD_API_KEY PUBLIC_KEY VLLM_API_KEY"));
        assert!(!comfy[2].contains("vllm"));
    }
}
