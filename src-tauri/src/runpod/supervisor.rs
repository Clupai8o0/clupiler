//! One worker per run. Neither the dispatcher nor a run ever waits for another
//! run's API calls, tunnel, backoff, or the account's balance and cleanup work.
use super::*;
use std::thread;

impl Service {
    /// A notification belongs to every worker, including one still in a call.
    fn wait(&self, generation: u64, seconds: Option<u64>) {
        let seen = guard(&self.seen);
        let idle = |s: &mut Seen| !s.quitting && s.wake == generation;
        if let Some(seconds) = seconds {
            drop(
                self.bell
                    .wait_timeout_while(seen, Duration::from_secs(seconds), idle),
            );
        } else {
            drop(self.bell.wait_while(seen, idle));
        }
    }

    pub(super) fn shutdown(&self) {
        // As on sleep or a crash, keep the leases and records for the next launch.
        guard(&self.seen).quitting = true;
        self.bell.notify_all();
    }
}

pub(super) fn start(service: &Arc<Service>, app: &AppHandle) {
    let (account, window) = (service.clone(), app.clone());
    guard(&service.seen).refresh = recent_run(&service.shared.get());
    thread::spawn(move || maintain(&account, &window));
    let (service, app) = (service.clone(), app.clone());
    thread::spawn(move || dispatch(&service, |_, s| real(s), move |s| s.publish(&app)));
}

fn real(service: &Arc<Service>) -> Real {
    Real {
        service: service.clone(),
        account: service.shared.get().account,
        link: None,
        http: ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(4))
            .redirects(0)
            .build(),
    }
}

pub(super) fn dispatch<W: World + 'static>(
    service: &Arc<Service>,
    world: impl Fn(&str, &Arc<Service>) -> W,
    publish: impl Fn(&Service) + Clone + Send + 'static,
) {
    let mut workers = HashMap::<String, thread::JoinHandle<()>>::new();
    loop {
        let generation = {
            let seen = guard(&service.seen);
            if seen.quitting {
                return;
            }
            seen.wake
        };
        workers.retain(|_, worker| !worker.is_finished());
        let store = service.shared.get();
        for run in &store.runs {
            if workers.contains_key(&run.id) {
                continue;
            }
            let service = service.clone();
            let id = run.id.clone();
            let engine = Engine::new(
                world(&id, &service),
                service.shared.clone(),
                Some(id.clone()),
            );
            let publish = publish.clone();
            let worker = thread::Builder::new()
                .name(format!("runpod-{id}"))
                .spawn(move || supervise(&service, id, engine, publish));
            if let Ok(worker) = worker {
                workers.insert(run.id.clone(), worker);
            }
        }
        // Recheck for a worker that couldn't start or exited unexpectedly.
        service.wait(generation, on(&store).then_some(5));
    }
}

fn supervise<W: World>(
    service: &Service,
    id: String,
    mut engine: Engine<W>,
    publish: impl Fn(&Service),
) {
    loop {
        let generation = {
            let seen = guard(&service.seen);
            if seen.quitting {
                return;
            }
            engine.watched = seen
                .watchers
                .iter()
                .any(|(_, watched)| watched.as_ref().is_none_or(|watched| *watched == id));
            seen.wake
        };
        let next = step(&mut engine);
        let mut seen = guard(&service.seen);
        seen.refused.remove(&Some(id.clone()));
        seen.problems.remove(&id);
        if next.is_none() {
            seen.menu_owner.remove(&id);
            seen.watchers
                .retain(|(_, watched)| watched.as_ref() != Some(&id));
            drop(seen);
            service.wake(true);
            publish(service);
            return;
        }
        if engine.refused() {
            seen.refused.insert(Some(id.clone()));
        }
        if let Some(problem) = &engine.problem {
            seen.problems.insert(id.clone(), problem.clone());
        }
        drop(seen);
        publish(service);
        service.wait(generation, next);
    }
}

fn step<W: World>(engine: &mut Engine<W>) -> Option<u64> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| engine.step())).unwrap_or(Some(10))
}

fn maintain(service: &Arc<Service>, app: &AppHandle) {
    let mut engine = Engine::new(real(service), service.shared.clone(), None);
    loop {
        let (generation, watched, refresh) = {
            let open = app.webview_windows();
            let mut seen = guard(&service.seen);
            if seen.quitting {
                return;
            }
            seen.watchers.retain(|(label, _)| open.contains_key(label));
            (
                seen.wake,
                !seen.watchers.is_empty(),
                std::mem::take(&mut seen.refresh),
            )
        };
        if !service.shared.same_account(&engine.world.account) {
            // Timers for late pods and queue lookups belong to the old account.
            engine = Engine::new(real(service), service.shared.clone(), None);
        }
        let next = step(&mut engine);
        {
            let mut seen = guard(&service.seen);
            if engine.refused() {
                seen.refused.insert(None);
            } else {
                seen.refused.remove(&None);
            }
        }
        let old = watched && unix_now() - guard(&service.seen).checked_at >= 60;
        if (refresh || old) && service.shared.get().has_key {
            look_around(service, &engine);
        }
        service.publish(app);
        let periodic = watched || on(&service.shared.get());
        service.wait(generation, next.or(periodic.then_some(60)));
    }
}
