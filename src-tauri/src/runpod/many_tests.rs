//! Several paid runs sharing the real store, dispatcher and command handlers.
use super::*;
use crate::runpod::{
    chat_use, endpoint, guard, no_run, provider_id, reserve, stop, stop_all, supervisor,
    tests::test_service, Service, ACCOUNT_KEY,
};
use std::sync::{mpsc, Barrier};
use std::time::{Duration, Instant};

fn card(id: &str, limit: f64) -> Quote {
    let mut card = temporary_run().quote;
    card.id = id.into();
    card.chat = Some(id.into());
    card.setup.model = format!("org/{id}");
    card.limit_usd = limit;
    card.setup.limit_usd = limit;
    card.made_at = crate::runpod::unix_now();
    card.expires_at = card.made_at + QUOTE_LIFE;
    card
}

fn wait_for(events: &mpsc::Receiver<()>, done: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(3);
    while !done() {
        events
            .recv_timeout(until.saturating_duration_since(Instant::now()))
            .unwrap();
    }
}

#[test]
fn a_hung_lookup_never_delays_another_runs_limit_or_time_stop() {
    for why in [StopReason::Limit, StopReason::Time] {
        let dir = tempfile::tempdir().unwrap();
        let service = Arc::new(test_service(dir.path()));
        let slow = Stage::ready();
        let fast = Stage::ready();
        let mut other = fast.run();
        other.id = "fast".into();
        other.quote.setup.model = "another/model".into();
        let now = fast.fake.now();
        if why == StopReason::Limit {
            other.limit_usd = 1.;
        } else {
            other.end_by = now + 200 + rules::STOP_DELAY;
        }
        let at = rules::hard_end(
            end_of(&other),
            rules::limit_time(&other.pods, other.limit_usd, now),
        );
        assert!(at > now && at < now + 900);
        service
            .shared
            .change(|s| {
                s.runs = vec![slow.run(), other];
                Ok(())
            })
            .unwrap();
        let (entered, hung) = mpsc::channel();
        let (release, resume) = mpsc::channel();
        slow.fake.play().hang = Some((entered, resume));
        let (updates, events) = mpsc::channel();
        std::thread::scope(|scope| {
            let supervisor = scope.spawn(|| {
                supervisor::dispatch(
                    &service,
                    |id, _| {
                        if id == "fast" {
                            fast.fake.clone()
                        } else {
                            slow.fake.clone()
                        }
                    },
                    move |_| {
                        let _ = updates.send(());
                    },
                )
            });
            struct Shutdown<'a>(&'a Service);
            impl Drop for Shutdown<'_> {
                fn drop(&mut self) {
                    self.0.shutdown();
                }
            }
            let shutdown = Shutdown(&service);
            hung.recv_timeout(Duration::from_secs(3)).unwrap();
            wait_for(&events, || {
                service.shared.get().live("fast").unwrap().off_at == Some(at)
            });
            fast.fake.pass(at - now);
            // Wake as after sleep. No time passes on the fake clock during the stop.
            service.wake(false);
            wait_for(&events, || service.shared.get().live("fast").is_none());
            let store = service.shared.get();
            assert_eq!(store.past[0].stop_reason, Some(why));
            assert_eq!(store.past[0].ended_at, Some(at));
            assert_eq!(fast.fake.play().deleted, ["pod1"]);
            assert_eq!(store.runs[0].id, "run1");
            assert!(slow.fake.play().deleted.is_empty());
            stop_all(&service).unwrap();
            release.send(()).unwrap();
            wait_for(&events, || service.shared.get().runs.is_empty());
            assert_eq!(slow.fake.play().deleted, ["pod1"]);
            drop(shutdown);
            supervisor.join().unwrap();
        });
    }
}

#[test]
fn simultaneous_different_starts_cannot_spend_the_same_cents() {
    for (click, together, budget) in [
        (true, 39.99, 100.),
        (false, 39.99, 100.),
        (false, 40., 39.99),
    ] {
        let stage = Stage::cards();
        stage.budget(budget);
        let shared = &stage.engine.shared;
        shared
            .change(|s| {
                s.set_together(together)?;
                s.quotes[1].setup.model = "another/model".into();
                Ok(())
            })
            .unwrap();
        let gate = Barrier::new(2);
        let start = |idx: usize| {
            let quote = shared.get().quotes[idx].clone();
            let prices = stage.fake.prices(&quote).unwrap();
            gate.wait();
            let chat = if click { None } else { quote.chat.as_deref() };
            shared
                .change(|s| start_run(s, &quote, chat, &prices, 100., stage.fake.now(), &quote.id))
        };
        std::thread::scope(|scope| {
            let a = scope.spawn(|| start(0));
            let b = start(1);
            let answers = [a.join().unwrap(), b];
            assert_eq!(
                answers
                    .iter()
                    .filter(|a| a.as_ref().is_ok_and(|r| r.started))
                    .count(),
                1
            );
            if budget < together {
                let why = answers
                    .into_iter()
                    .find_map(|answer| answer.unwrap().why)
                    .unwrap();
                assert!(why.contains("$19.99"));
            } else {
                let why = answers.into_iter().find_map(Result::err).unwrap();
                assert!(why.contains("$39.99") && why.contains("$20.00") && why.contains("chat"));
            }
        });
        let saved = store::read(&shared.path).unwrap();
        assert_eq!(
            saved.together().left_usd,
            if together == 40. { 20. } else { 19.99 }
        );
        assert_eq!(saved.runs.len(), 1);
        assert_eq!(saved.quotes.len(), 1);
        assert_eq!(
            saved.budget_view().unwrap().unwrap().used_usd,
            if click { 0. } else { 20. }
        );
    }
}

#[test]
fn four_places_include_queued_sold_out_and_stopping_runs() {
    let stage = Stage::cards();
    let shared = &stage.engine.shared;
    shared
        .change(|s| {
            s.quotes = (1..=6).map(|i| card(&i.to_string(), 5.)).collect();
            s.set_budget(50., stage.fake.now())
        })
        .unwrap();
    for id in ["1", "2", "3", "4"] {
        assert!(stage.start(id, Some(id), 50.).unwrap().started);
    }
    shared
        .change(|s| {
            s.runs[0].phase = Phase::Queued;
            s.runs[1].phase = Phase::NoStock;
            s.runs[2].phase = Phase::Stopping;
            s.quotes[1].setup.model = "ORG/2".into();
            s.quotes[1].setup.revision = "b".repeat(40);
            Ok(())
        })
        .unwrap();
    let before = shared.get();
    for chat in [None, Some("5")] {
        assert!(stage.start("5", chat, 50.).unwrap_err().contains("Four"));
    }
    let sold = &before.runs[1].id;
    assert!(stage.start("6", Some("6"), 50.).unwrap_err().contains(sold));
    let next = stage.start("6", None, 50.).unwrap().run_id.unwrap();
    let after = shared.get();
    assert_eq!(&after.past[0].id, sold);
    assert_eq!(after.runs.len(), 4);
    assert_eq!(after.runs[3].id, next);
    assert_eq!(after.runs[0], before.runs[0]);
    assert_eq!(after.runs[1..3], before.runs[2..4]);
    assert_eq!(after.budget_view().unwrap().unwrap().used_usd, 15.);
}

#[test]
fn whole_cents_asks_and_unanswered_pods_count_against_together() {
    let mut store = Store::default();
    for bad in [0.49, 500.01, 0.501, f64::INFINITY, f64::NAN] {
        assert!(store.set_together(bad).is_err());
        assert_eq!(store.together_usd, 40.);
    }
    for amount in [0.5, 1.13, 500., 5.10] {
        store.set_together(amount).unwrap();
    }
    let now = crate::runpod::unix_now();
    for id in ["a", "b"] {
        store.runs.push(Run::new(id.into(), card(id, 2.05), now));
    }
    let ask = extend(&mut store, "a", 1, 3.05, Some("a"), now)
        .unwrap()
        .ask_id
        .unwrap();
    let other = extend(&mut store, "b", 1, 2.06, Some("b"), now)
        .unwrap()
        .ask_id
        .unwrap();
    assert!(answer_ask(&mut store, "gone", true, now).is_err());
    answer_ask(&mut store, &other, true, now).unwrap();
    assert_eq!(store.together().left_usd, 0.99);
    assert!(answer_ask(&mut store, &ask, true, now).is_err());
    let mut b = store.runs.pop().unwrap();
    b.phase = Phase::Stopped;
    store.archive(b).unwrap();
    assert_eq!(store.together().left_usd, 3.05);
    for name in ["one", "two"] {
        store.loose.push(Loose {
            name: name.into(),
            run: "b".into(),
            account: String::new(),
            until: now + 10,
            nothing: false,
            ..Loose::default()
        });
    }
    assert_eq!(store.together().left_usd, 0.99);
    assert!(extend(&mut store, "a", 0, 3.05, None, now).is_err());
    store.loose.clear();
    store.past[0].unseen = true;
    assert_eq!(store.together().left_usd, 0.99);
    extend(&mut store, "a", 0, 3.04, None, now).unwrap();
    assert_eq!(store.together().left_usd, 0.);
    store.set_together(0.5).unwrap();
    assert!(extend(&mut store, "a", 0, 3.05, None, now).is_err());
    store.together_usd = 501.;
    assert!(extend(&mut store, "a", 0, 3.05, None, now).is_err());
}

#[test]
fn different_models_cannot_write_the_same_volume_even_from_two_cards() {
    let stage = Stage::cards();
    let shared = &stage.engine.shared;
    shared
        .change(|s| {
            for q in &mut s.quotes {
                q.setup.model = format!("owner/{}", q.id);
                q.setup.temporary = false;
                q.volume_id = Some("shared".into());
                q.needs_download = false;
            }
            Ok(())
        })
        .unwrap();
    stage.start("one", None, 100.).unwrap();
    for chat in [None, Some("two")] {
        let why = stage.start("two", chat, 100.).unwrap_err();
        assert!(why.contains("storage") && why.contains(&stage.run().id));
    }
    assert_eq!(shared.get().quotes.len(), 1);
}

#[test]
fn endpoints_keys_ports_use_and_chat_notifications_belong_to_one_run() {
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    let stage = Stage::cards();
    let mut ids = vec![];
    for (id, repo, kind) in [
        ("a", "one/model", Kind::Text),
        ("b", "two/model", Kind::Text),
        ("c", "two/model", Kind::Image),
    ] {
        let mut q = card(id, 5.);
        q.setup.model = repo.into();
        q.setup.kind = kind;
        let prices = stage.fake.prices(&q).unwrap();
        service
            .shared
            .change(|s| {
                s.change_account(Some("me".into()));
                s.put_quote(q.clone());
                Ok(())
            })
            .unwrap();
        let answer = reserve(&service, &q, None, &prices, 100., 0).unwrap();
        ids.push(answer.run_id.unwrap());
    }
    let (a, b, image) = (&ids[0], &ids[1], &ids[2]);
    let windows = ["main".into(), "second".into()];
    let entry = |id: &str, label| endpoint(&service, id, label, &windows).unwrap();
    assert!(entry(a, "main").is_none());
    service
        .shared
        .change(|s| {
            for run in &mut s.runs {
                run.set_phase(Phase::Ready, T0);
                run.last_active = 1;
            }
            Ok(())
        })
        .unwrap();
    let state = serde_json::to_value(service.snapshot()).unwrap();
    assert!(state.get("run").is_none() && state.get("localUrl").is_none());
    assert_eq!(
        state["together"],
        serde_json::json!({"limitUsd":40., "usedUsd":15.,"leftUsd":25.})
    );
    let first = entry(a, "main").unwrap();
    let second = entry(b, "second").unwrap();
    assert!(first.mine && second.mine);
    assert!(first.id.starts_with("clupiler-runpod-one-model-"));
    assert_eq!(first.id, provider_id("One/Model"));
    assert_eq!(first.name, "Runpod (one)");
    assert_eq!(second.name, "Runpod (two)");
    assert_ne!(provider_id("a-b/c"), provider_id("a/b-c"));
    assert_ne!(first.id, second.id);
    assert_ne!(first.url, second.url);
    assert_ne!(first.key, second.key);
    assert!(!state.to_string().contains(&first.key));
    assert_eq!(state["runs"][1]["localUrl"], second.url);
    for i in [0, 1] {
        assert_ne!(state["runs"][i]["localPort"], state["runs"][2]["localPort"]);
    }
    assert!(entry(b, "main").unwrap().key.is_empty());
    assert!(entry(image, "main").is_none());
    assert!(chat_use(&service, image).is_err());
    chat_use(&service, b).unwrap();
    service
        .shared
        .change(|s| {
            assert!(told(s, b));
            assert!(!told(s, b));
            Ok(())
        })
        .unwrap();
    let old = service.shared.get();
    assert_eq!(old.runs[0].last_active, 1);
    assert!(old.runs[1].last_active > 1);
    assert!(!old.runs[0].told && old.runs[1].told && !old.runs[2].told);
    assert!(no_run(&service, "key still needed").is_err());
    let why = stop(&service, None).unwrap_err();
    for run in &old.runs {
        assert!(why.contains(&run.id) && why.contains(&run.quote.setup.model));
    }
    assert!(stop(&service, Some("stale")).is_err());
    stop(&service, Some(a)).unwrap();
    assert!(entry(a, "main").is_none());
    service.forget_run(&old.runs[0]);
    assert!(service
        .secrets
        .get(&old.runs[0].model_key_name())
        .unwrap()
        .is_none());
    assert_eq!(entry(b, "second").unwrap().key, second.key);
    assert_eq!(guard(&service.seen).menu_owner[b], "second");
    assert_eq!(service.shared.get().runs[1..], old.runs[1..]);
}

#[test]
fn stop_all_also_ends_a_start_that_is_still_asking_for_prices() {
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    let q = card("a", 5.);
    let prices = Stage::cards().fake.prices(&q).unwrap();
    service
        .shared
        .change(|s| {
            s.change_account(Some("me".into()));
            s.put_quote(q.clone());
            Ok(())
        })
        .unwrap();
    stop_all(&service).unwrap();
    let late = reserve(&service, &q, None, &prices, 100., 0);
    assert!(late.unwrap_err().contains("turned off while"));
    assert!(service.shared.get().runs.is_empty());
    assert!(
        reserve(&service, &q, None, &prices, 100., 1)
            .unwrap()
            .started
    );
}

#[test]
fn stop_all_retries_a_failed_delete_without_holding_the_other_open() {
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    let failed = Stage::ready();
    let ok = Stage::ready();
    let mut other = ok.run();
    other.id = "other".into();
    other.quote.setup.model = "org/second".into();
    service
        .shared
        .change(|s| {
            s.runs = vec![failed.run(), other];
            Ok(())
        })
        .unwrap();
    failed.fake.play().delete_fails = true;
    let mut a = Engine::new(
        failed.fake.clone(),
        service.shared.clone(),
        Some("run1".into()),
    );
    let mut b = Engine::new(
        ok.fake.clone(),
        service.shared.clone(),
        Some("other".into()),
    );
    stop_all(&service).unwrap();
    let saved = store::read(&service.shared.path).unwrap();
    assert!(saved
        .runs
        .iter()
        .all(|r| r.stop_wanted == Some(StopReason::User)));
    for _ in 0..2 {
        a.step();
        b.step();
    }
    let store = service.shared.get();
    assert_eq!(store.past[0].id, "other");
    assert_eq!(store.select(None).unwrap().phase, Phase::Stopping);
    assert!(a.problem.is_some());
    assert!(no_run(&service, "key still needed").is_err());
    assert!(stop(&service, Some("other")).is_err());
    stop(&service, None).unwrap();
    failed.fake.play().delete_fails = false;
    assert_eq!(a.step(), None);
    assert_eq!(service.shared.get().past.len(), 2);
    assert!(no_run(&service, "key still needed").is_ok());
    assert!(stop(&service, None).is_err());
    assert!(stop_all(&service).is_ok());
}

#[test]
fn cleanup_recognizes_all_live_pods_and_never_touches_a_stranger() {
    let stage = Stage::ready();
    let mut other = stage.run();
    other.id = "other".into();
    other.pods[0].id = Some("pod2".into());
    other.pods[0].name = "second".into();
    other.quote.setup.model = "org/second".into();
    stage
        .engine
        .shared
        .change(|s| {
            s.runs.push(other);
            Ok(())
        })
        .unwrap();
    {
        let mut play = stage.fake.play();
        let mut pod = play.pods[0].clone();
        pod.view.id = "pod2".into();
        pod.view.name = "second".into();
        play.pods.push(pod.clone());
        pod.view.id = "foreign".into();
        play.pods.push(pod);
    }
    let unknown = stage.cleanup.unknown().unwrap();
    assert_eq!(unknown.len(), 1);
    assert_eq!(unknown[0].id, "foreign");
    assert!(stage.fake.play().deleted.is_empty());
}

#[test]
fn loose_creates_hold_the_money_and_volume_even_after_history_fills_up() {
    let mut stage = Stage::cards();
    stage.budget(40.);
    let shared = &stage.engine.shared;
    let now = stage.fake.now();
    shared
        .change(|s| {
            let mut run = a_run(false);
            run.set_phase(Phase::Stopped, now);
            run.agent_usd = 20.;
            run.budget_id = Some(s.budget.as_ref().unwrap().id.clone());
            s.archive(run)?;
            Ok(())
        })
        .unwrap();
    let run = &shared.get().past[0];
    for name in ["lost1", "lost2"] {
        assert!(stage.engine.watch_for(run, name, now + 60).is_ok());
    }
    shared
        .change(|s| {
            for i in 0..store::PAST_RUNS {
                let mut stopped = Run::new(format!("done{i}"), card("q", 2.), now);
                stopped.set_phase(Phase::Stopped, now);
                s.archive(stopped)?;
            }
            Ok(())
        })
        .unwrap();
    stage.relaunch();
    let s = stage.engine.shared.get();
    assert!(s.past.iter().all(|r| r.id != "run1"));
    assert_eq!(s.together().used_usd, 20.);
    assert_eq!(s.budget_view().unwrap().unwrap().used_usd, 20.);
    assert!(s.volume_pending("vol0"));
    stage.fake.pass(61);
    stage.cleanup.step();
    let s = stage.engine.shared.get();
    assert!(!s.volume_pending("vol0"));
    assert_eq!(s.together().used_usd, 0.);
    assert_eq!(s.budget_view().unwrap().unwrap().used_usd, 20.);
}

#[test]
fn lowering_together_keeps_existing_time_but_no_start_can_exceed_it() {
    let stage = Stage::cards();
    stage.start("one", None, 100.).unwrap();
    stage.engine.shared.change(|s| s.set_together(10.)).unwrap();
    stage.extend(5, 20., None).unwrap();
    stage
        .engine
        .shared
        .change(|s| {
            s.runs[0].phase = Phase::NoStock;
            Ok(())
        })
        .unwrap();
    assert!(stage
        .start("two", None, 100.)
        .unwrap_err()
        .contains("$10.00"));
    assert!(stage.engine.shared.get().past.is_empty());
    // An unconfirmed earlier attempt stays charged after this replacement.
    stage
        .engine
        .shared
        .change(|s| {
            s.set_together(39.99)?;
            s.runs[0].unseen = true;
            Ok(())
        })
        .unwrap();
    assert!(stage
        .start("two", None, 100.)
        .unwrap_err()
        .contains("$39.99"));
    stage.engine.shared.change(|s| s.set_together(40.)).unwrap();
    assert!(stage.start("two", None, 100.).unwrap().started);
    assert_eq!(stage.engine.shared.get().together().used_usd, 40.);
}

#[test]
fn a_relaunch_recovers_both_leases_and_bills_only_until_each_pod_went_off() {
    let mut first = Stage::ready();
    let second = Stage::ready();
    let mut other = second.run();
    other.id = "second".into();
    other.quote.setup.model = "another/repo".into();
    other.quote.setup.quiet_minutes = 30;
    other.quote.volume_id = Some("vol2".into());
    first
        .engine
        .shared
        .change(|s| {
            s.runs.push(other);
            Ok(())
        })
        .unwrap();
    let mut worker = Engine::new(
        second.fake.clone(),
        first.engine.shared.clone(),
        Some("second".into()),
    );
    second.fake.play().metrics = metrics(1, 20);
    second.fake.play().status = serde_json::json!({"selfStop":true});
    assert!(worker.ask_status("pod1").is_ok());
    first.engine.step();
    worker.step();
    let saved = store::read(&first.engine.shared.path).unwrap();
    let (a, b) = (&saved.runs[0], &saved.runs[1]);
    // One pod proved it for the account.
    assert!(a.self_stop_proven && b.self_stop_proven);
    assert_eq!(a.live.running, 0);
    assert_eq!(b.live.running, 1);
    assert!(a.last_active < b.last_active);
    assert!(a.off_at.unwrap() < b.off_at.unwrap());
    first.fake.pass(10 * 3600);
    second.fake.pass(10 * 3600);
    first.relaunch();
    let mut worker = Engine::new(
        second.fake.clone(),
        first.engine.shared.clone(),
        Some("second".into()),
    );
    for _ in 0..2 {
        first.engine.step();
        worker.step();
    }
    let s = first.engine.shared.get();
    assert!(s.runs.is_empty());
    assert_eq!(s.past.len(), 2);
    for run in s.past {
        let at = saved.live(&run.id).unwrap().off_at.unwrap();
        assert_eq!(run.stop_reason, Some(StopReason::Quiet));
        assert!(run.pods[0].ended_at.unwrap() <= at + SETTLE);
    }
}

#[test]
fn balance_accounts_for_what_is_still_unspent_and_agents_keep_paying_for_past_runs() {
    let stage = Stage::cards();
    stage.budget(40.);
    let now = stage.fake.now();
    let shared = &stage.engine.shared;
    shared
        .change(|s| {
            s.quotes[1].setup.model = "other/repo".into();
            Ok(())
        })
        .unwrap();
    stage.start("one", Some("one"), 50.).unwrap();
    let mut record = Stage::ready().run().pods.remove(0);
    record.rate = 4.;
    record.asked_at = now - 900;
    record.rate_from = None;
    shared
        .change(|s| {
            s.runs[0].pods.push(record);
            Ok(())
        })
        .unwrap();
    assert!(stage
        .start("two", Some("two"), 22.99)
        .unwrap_err()
        .contains("balance"));
    assert!(stage.start("two", Some("two"), 23.).unwrap().started);
    shared
        .change(|s| {
            let mut finished = s.runs.remove(0);
            finished.pods[0].ended_at = Some(now);
            finished.spent_usd = rules::spent(&finished.pods, now);
            finished.set_phase(Phase::Stopped, now);
            s.archive(finished)
        })
        .unwrap();
    assert_eq!(shared.get().budget_view().unwrap().unwrap().used_usd, 21.);
    assert_eq!(shared.get().together().used_usd, 20.);
    assert!(!stage.extend(0, 39.01, Some("two")).unwrap().done);
    assert!(stage.extend(0, 39., Some("two")).unwrap().done);
}

fn chat_store() -> Store {
    let mut store = Store::default();
    store.change_account(Some("me".into()));
    for id in ["vol", "other"] {
        store.volumes.push(OwnVolume {
            id: Some(id.into()),
            name: format!("Clupiler {id}"),
            size_gb: 100,
            data_center: "A".into(),
            gb_month: 0.07,
            models: vec!["org/model@revision".into()],
            made_for: "org/model@revision".into(),
            account: "me".into(),
            asked_at: 0,
        });
    }
    store
}

fn answer(
    service: &Service,
    id: &str,
    yes: bool,
    now: impl Fn() -> i64,
    delete: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    crate::runpod::answer(
        service,
        id,
        yes,
        now,
        |_| Ok("me".into()),
        delete,
        |_| false,
    )
}

fn chat_ask(store: &mut Store, chat: &str, kind: AskKind, now: i64) -> String {
    let answer = if kind == AskKind::Extend {
        store
            .runs
            .push(Run::new("extend".into(), card("extend", 5.), now));
        extend(store, "extend", 10, 6., Some(chat), now).unwrap()
    } else {
        store
            .agent_ask(chat, kind, Some(60.), Some("vol"), now)
            .unwrap()
    };
    assert!(!answer.done);
    answer.ask_id.unwrap()
}

#[test]
fn a_card_asked_for_while_its_chat_was_deleted_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    let ask = |chat: &str| {
        crate::runpod::agent_ask(
            &service,
            chat,
            AskKind::Key,
            None,
            None,
            crate::runpod::unix_now,
        )
    };
    ask("gone").unwrap();
    service.forget_chat("gone").unwrap();
    assert!(service.shared.get().asks.is_empty());
    assert!(ask("gone").unwrap_err().contains("deleted"));
    assert!(!ask("kept").unwrap().done);
}

#[test]
fn a_price_check_that_outlives_its_chat_saves_no_card() {
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    service
        .shared
        .change(|store| {
            store.has_key = true;
            Ok(())
        })
        .unwrap();
    let account = service.shared.get().account;
    let save = |chat: &str| {
        let mut quote = card(chat, 5.);
        quote.chat = Some(chat.into());
        crate::runpod::save_card(&service, &quote, 0, &account)
    };
    service.forget_chat("gone").unwrap();
    assert!(save("gone").unwrap_err().contains("deleted"));
    save("kept").unwrap();
    assert_eq!(service.shared.get().quotes.len(), 1);
}

#[test]
fn a_chat_deleted_a_moment_ago_can_still_cut_spending() {
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    service
        .shared
        .change(|store| {
            *store = chat_store();
            Ok(())
        })
        .unwrap();
    service.forget_chat("gone").unwrap();
    let ask = |amount: f64| {
        crate::runpod::agent_ask(
            &service,
            "gone",
            AskKind::Budget,
            Some(amount),
            None,
            crate::runpod::unix_now,
        )
    };
    assert!(ask(0.).unwrap().done);
    assert!(service.shared.get().budget.is_none());
}

#[test]
fn a_deleted_chat_takes_its_cards_along_and_leaves_its_run_on() {
    let now = 1_000;
    let mut store = chat_store();
    for chat in ["gone", "kept"] {
        chat_ask(&mut store, chat, AskKind::Budget, now);
        let mut quote = card(chat, 5.);
        quote.chat = Some(chat.into());
        store.runs.push(Run::new(chat.into(), quote.clone(), now));
        store.put_quote(quote);
    }
    let runs = store.runs.len();
    store.forget_chat("gone");
    let asks: Vec<_> = store.asks.iter().map(|ask| ask.chat.as_str()).collect();
    assert_eq!(asks, ["kept"]);
    assert!(store
        .quotes
        .iter()
        .all(|q| q.chat.as_deref() != Some("gone")));
    assert_eq!(store.runs.len(), runs);
    let run = |id: &str| store.runs.iter().find(|run| run.id == id).unwrap();
    assert_eq!((&run("gone").chat, &run("gone").quote.chat), (&None, &None));
    assert_eq!(run("kept").chat.as_deref(), Some("kept"));
}

#[test]
fn every_card_can_be_declined_without_changing_the_account() {
    for kind in [
        AskKind::Extend,
        AskKind::Budget,
        AskKind::Together,
        AskKind::Delete,
        AskKind::Key,
        AskKind::Forget,
    ] {
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(dir.path());
        let now = crate::runpod::unix_now();
        let id = service
            .shared
            .change(|store| {
                *store = chat_store();
                Ok(chat_ask(store, "chat", kind, now))
            })
            .unwrap();
        let mut expected = service.shared.get();
        expected.asks.clear();
        answer(
            &service,
            &id,
            false,
            || now,
            |_| panic!("No must not delete"),
        )
        .unwrap();
        assert_eq!(service.shared.get(), expected, "{kind:?}");
        assert_eq!(store::read(&service.shared.path).unwrap(), expected);
    }
}

#[test]
fn every_expired_card_refuses_yes_and_no_and_keeps_the_ask() {
    for kind in [
        AskKind::Extend,
        AskKind::Budget,
        AskKind::Together,
        AskKind::Delete,
        AskKind::Key,
        AskKind::Forget,
    ] {
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(dir.path());
        let now = crate::runpod::unix_now();
        let id = service
            .shared
            .change(|store| {
                *store = chat_store();
                Ok(chat_ask(store, "chat", kind, now))
            })
            .unwrap();
        let before = service.shared.get();
        let expires = before.asks[0].expires_at;
        assert_eq!(
            expires - now,
            if kind == AskKind::Key {
                86_400
            } else {
                QUOTE_LIFE
            }
        );
        for yes in [false, true] {
            let why = answer(
                &service,
                &id,
                yes,
                || expires,
                |_| panic!("Expired cards must not delete"),
            )
            .unwrap_err();
            assert!(why.contains("expired"), "{kind:?}: {why}");
            assert_eq!(service.shared.get(), before);
        }
    }
}

#[test]
fn yes_applies_each_card_once_and_key_requires_its_field() {
    for kind in [
        AskKind::Extend,
        AskKind::Budget,
        AskKind::Together,
        AskKind::Delete,
        AskKind::Key,
        AskKind::Forget,
    ] {
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(dir.path());
        service.secrets.set(ACCOUNT_KEY, "saved-key").unwrap();
        *guard(&service.key) = Some("saved-key".into());
        let now = crate::runpod::unix_now();
        let id = service
            .shared
            .change(|store| {
                *store = chat_store();
                Ok(chat_ask(store, "chat", kind, now))
            })
            .unwrap();
        let before = service.shared.get();
        let mut deleted = false;
        let result = answer(
            &service,
            &id,
            true,
            || now,
            |id| {
                assert_eq!(kind, AskKind::Delete);
                assert_eq!(id, "vol");
                assert!(service.clicks.try_lock().is_err());
                assert_eq!(service.shared.get(), before);
                deleted = true;
                Ok(())
            },
        );
        if kind == AskKind::Key {
            assert!(result.unwrap_err().contains("field"));
            assert_eq!(service.shared.get(), before);
            continue;
        }
        result.unwrap();
        let after = service.shared.get();
        assert!(after.asks.is_empty(), "{kind:?}");
        match kind {
            AskKind::Extend => {
                assert_eq!(after.runs[0].limit_usd, 6.);
                assert_eq!(after.runs[0].end_by, before.runs[0].end_by + 600);
            }
            AskKind::Budget => assert_eq!(after.budget.unwrap().amount_usd, 60.),
            AskKind::Together => assert_eq!(after.together_usd, 60.),
            AskKind::Delete => {
                assert!(deleted);
                assert_eq!(after.volumes.len(), 1);
            }
            AskKind::Forget => {
                assert!(!after.has_key);
                assert!(service.secrets.get(ACCOUNT_KEY).unwrap().is_none());
                assert!(guard(&service.key).is_none());
            }
            AskKind::Key => unreachable!(),
        }
        assert!(answer(
            &service,
            &id,
            true,
            || now,
            |_| panic!("No repeat deletion")
        )
        .is_err());
    }
}

#[test]
fn agent_requests_cannot_spend_delete_or_touch_the_key() {
    let now = crate::runpod::unix_now();
    for kind in [
        AskKind::Budget,
        AskKind::Together,
        AskKind::Delete,
        AskKind::Key,
        AskKind::Forget,
    ] {
        let mut store = chat_store();
        let before = store.clone();
        chat_ask(&mut store, "chat", kind, now);
        let ask = store.asks.pop().unwrap();
        assert_eq!(store, before, "{kind:?}");
        assert_eq!(ask.kind, kind);
        assert_eq!(ask.volume.is_some(), kind == AskKind::Delete);
        if let Some(volume) = ask.volume {
            assert_eq!(
                (volume.id.as_str(), volume.name.as_str()),
                ("vol", "Clupiler vol")
            );
            assert_eq!(volume.month_usd, 0.07 * 100.);
            assert_eq!(volume.models, before.volumes[0].models);
        }
    }
    let mut store = chat_store();
    let before = store.clone();
    assert!(store
        .agent_ask("chat", AskKind::Extend, Some(80.), None, now)
        .is_err());
    assert_eq!(store, before);
}

#[test]
fn only_key_cards_can_be_asked_for_without_a_saved_key() {
    let now = crate::runpod::unix_now();
    let mut store = Store::default();
    for kind in [
        AskKind::Budget,
        AskKind::Together,
        AskKind::Delete,
        AskKind::Forget,
    ] {
        assert!(store
            .agent_ask("chat", kind, Some(0.), Some("vol"), now)
            .is_err());
        assert!(store.asks.is_empty());
    }
    assert!(
        !store
            .agent_ask("chat", AskKind::Key, None, None, now)
            .unwrap()
            .done
    );
    assert_eq!(store.asks[0].expires_at, now + 86_400);
}

#[test]
fn ask_validation_reuses_the_money_and_chat_rules() {
    let now = crate::runpod::unix_now();
    let mut store = chat_store();
    for kind in [AskKind::Budget, AskKind::Together] {
        for bad in [
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            -1.,
            0.001,
            1.00001,
            500.01,
        ] {
            assert!(store.agent_ask("chat", kind, Some(bad), None, now).is_err());
        }
        assert!(store.agent_ask("chat", kind, None, None, now).is_err());
    }
    for kind in [
        AskKind::Budget,
        AskKind::Together,
        AskKind::Delete,
        AskKind::Key,
        AskKind::Forget,
    ] {
        for bad in [String::new(), "a".repeat(201)] {
            assert!(store
                .agent_ask(&bad, kind, Some(60.), Some("vol"), now)
                .is_err());
        }
    }
    assert!(store
        .agent_ask("chat", AskKind::Delete, None, None, now)
        .is_err());
    assert!(store.asks.is_empty());
    assert!(store.budget.is_none());
    assert_eq!(store.together_usd, 40.);
    for valid in [1., 1.13, 500.] {
        assert!(
            !store
                .agent_ask("chat", AskKind::Budget, Some(valid), None, now)
                .unwrap()
                .done
        );
    }
}

#[test]
fn budget_zero_is_immediate_and_drops_every_pending_budget_card() {
    let now = crate::runpod::unix_now();
    let mut store = chat_store();
    store.set_budget(10., now).unwrap();
    store
        .runs
        .push(Run::new("run".into(), card("run", 5.), now));
    store.runs[0].started_by_budget = true;
    for chat in ["one", "two"] {
        chat_ask(&mut store, chat, AskKind::Budget, now);
    }
    chat_ask(&mut store, "chat", AskKind::Key, now);
    let answer = store
        .agent_ask("chat", AskKind::Budget, Some(0.), None, now)
        .unwrap();
    assert!(answer.done && answer.ask_id.is_none());
    assert!(store.budget.is_none());
    assert!(!store.runs[0].started_by_budget);
    assert_eq!(store.asks.len(), 1);
    assert_eq!(store.asks[0].kind, AskKind::Key);
}

#[test]
fn total_limit_reductions_and_equal_values_apply_now_and_cancel_pending_raises() {
    let now = crate::runpod::unix_now();
    for amount in [0.5, 1.13, 40.] {
        let mut store = chat_store();
        chat_ask(&mut store, "one", AskKind::Together, now);
        chat_ask(&mut store, "two", AskKind::Together, now);
        chat_ask(&mut store, "chat", AskKind::Key, now);
        let answer = store
            .agent_ask("chat", AskKind::Together, Some(amount), None, now)
            .unwrap();
        assert!(answer.done && answer.ask_id.is_none());
        assert_eq!(store.together_usd, amount);
        assert_eq!(store.asks.len(), 1);
        assert_eq!(store.asks[0].kind, AskKind::Key);
    }
}

#[test]
fn cards_replace_only_the_same_kind_chat_and_storage_and_keep_the_newest_sixteen() {
    let now = crate::runpod::unix_now();
    let mut store = chat_store();
    for kind in [
        AskKind::Budget,
        AskKind::Together,
        AskKind::Delete,
        AskKind::Key,
        AskKind::Forget,
    ] {
        let first = chat_ask(&mut store, "chat", kind, now);
        let second = chat_ask(&mut store, "chat", kind, now + 1);
        chat_ask(&mut store, "another", kind, now + 2);
        assert!(store.asks.iter().all(|ask| ask.id != first));
        assert!(store.asks.iter().any(|ask| ask.id == second));
    }
    store
        .agent_ask("chat", AskKind::Delete, None, Some("other"), now + 3)
        .unwrap();
    assert_eq!(store.asks.len(), 11);
    for i in 0..16 {
        chat_ask(&mut store, &format!("new{i}"), AskKind::Key, now + 4 + i);
    }
    assert_eq!(store.asks.len(), 16);
    assert_eq!(store.asks[0].chat, "new0");
    assert_eq!(store.asks[15].chat, "new15");
}

#[test]
fn old_saved_asks_default_to_extend_and_the_new_fields_can_be_absent() {
    let now = crate::runpod::unix_now();
    let value = serde_json::json!({"asks": [{"id":"old", "chat":"chat", "madeAt":now, "expiresAt":now+QUOTE_LIFE, "runId":"extend", "addMinutes":5, "limitUsd":6.}]});
    let mut store = store::decode(&serde_json::to_vec(&value).unwrap()).unwrap();
    assert_eq!(store.asks[0].kind, AskKind::Extend);
    assert!(store.asks[0].volume.is_none());
    store
        .runs
        .push(Run::new("extend".into(), card("extend", 5.), now));
    answer_ask(&mut store, "old", true, now).unwrap();
    assert_eq!(store.runs[0].limit_usd, 6.);
    let sparse: Ask = serde_json::from_value(
        serde_json::json!({"id":"sparse", "chat":"chat", "madeAt":now, "expiresAt":now+QUOTE_LIFE}),
    )
    .unwrap();
    assert_eq!(sparse.kind, AskKind::Extend);
    assert_eq!(
        (
            sparse.run_id,
            sparse.add_minutes,
            sparse.limit_usd,
            sparse.volume
        ),
        (String::new(), 0, 0., None)
    );
}

#[test]
fn pruning_uses_runs_only_for_extend_and_account_storage_only_for_delete() {
    let now = crate::runpod::unix_now();
    let mut store = chat_store();
    for kind in [
        AskKind::Extend,
        AskKind::Budget,
        AskKind::Together,
        AskKind::Delete,
        AskKind::Key,
    ] {
        chat_ask(&mut store, "chat", kind, now);
    }
    store.runs.clear();
    chat_ask(&mut store, "chat", AskKind::Forget, now);
    store.prune(now);
    assert_eq!(store.asks.len(), 5);
    assert!(store.asks.iter().all(|ask| ask.kind != AskKind::Extend));
    store.volumes[0].account = "elsewhere".into();
    store.prune(now);
    assert_eq!(store.asks.len(), 4);
    assert!(store.asks.iter().all(|ask| ask.kind != AskKind::Delete));
    store.prune(now + QUOTE_LIFE);
    assert_eq!(store.asks.len(), 1);
    assert_eq!(store.asks[0].kind, AskKind::Key);
    store.prune(now + 86_400);
    assert!(store.asks.is_empty());
}

#[test]
fn saving_the_same_key_account_drops_key_cards_but_keeps_the_other_cards() {
    let now = crate::runpod::unix_now();
    for account in [Some("me".into()), Some("another".into()), None] {
        let mut store = chat_store();
        for chat in ["one", "two"] {
            chat_ask(&mut store, chat, AskKind::Key, now);
        }
        let budget = chat_ask(&mut store, "chat", AskKind::Budget, now);
        store.change_account(account.clone());
        if account.as_deref() == Some("me") {
            assert_eq!(store.asks.len(), 1);
            assert_eq!(store.asks[0].id, budget);
        } else {
            assert!(store.asks.is_empty());
        }
    }
}

#[test]
fn delete_is_refused_at_ask_and_click_while_a_run_or_cleanup_uses_storage() {
    let now = crate::runpod::unix_now();
    for pending in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(dir.path());
        let id = service
            .shared
            .change(|store| {
                *store = chat_store();
                let id = chat_ask(store, "chat", AskKind::Delete, now);
                if pending {
                    store.loose.push(Loose {
                        run: "lost".into(),
                        volume_id: Some("vol".into()),
                        account: store.account.clone(),
                        until: now + 60,
                        ..Loose::default()
                    });
                } else {
                    let mut run = Run::new("using".into(), card("using", 5.), now);
                    run.quote.volume_id = Some("vol".into());
                    store.runs.push(run);
                }
                assert!(store
                    .agent_ask("new", AskKind::Delete, None, Some("vol"), now)
                    .is_err());
                Ok(id)
            })
            .unwrap();
        let before = service.shared.get();
        assert!(
            answer(&service, &id, true, || now, |_| panic!("Storage is in use"))
                .unwrap_err()
                .contains("using")
        );
        assert_eq!(service.shared.get(), before);
    }
}

#[test]
fn delete_requires_storage_we_made_on_this_account_at_ask_and_click() {
    let now = crate::runpod::unix_now();
    let mut store = chat_store();
    assert!(store
        .agent_ask("chat", AskKind::Delete, None, Some("stranger"), now)
        .is_err());
    store.volumes[0].account = "elsewhere".into();
    assert!(store
        .agent_ask("chat", AskKind::Delete, None, Some("vol"), now)
        .is_err());
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    let id = service
        .shared
        .change(|store| {
            *store = chat_store();
            Ok(chat_ask(store, "chat", AskKind::Delete, now))
        })
        .unwrap();
    service
        .shared
        .hold(|store| {
            store.volumes[0].account = "elsewhere".into();
            Ok(())
        })
        .unwrap();
    assert!(answer(&service, &id, true, || now, |_| panic!("Foreign storage")).is_err());
}

#[test]
fn forget_rechecks_live_runs_and_keeps_the_key_on_refusal() {
    let now = crate::runpod::unix_now();
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    service.secrets.set(ACCOUNT_KEY, "saved-key").unwrap();
    let id = service
        .shared
        .change(|store| {
            *store = chat_store();
            let id = chat_ask(store, "chat", AskKind::Forget, now);
            store.runs.push(Run::new("on".into(), card("on", 5.), now));
            assert!(store
                .agent_ask("another", AskKind::Forget, None, None, now)
                .is_err());
            Ok(id)
        })
        .unwrap();
    let before = service.shared.get();
    assert!(answer(&service, &id, true, || now, |_| panic!("Not a delete")).is_err());
    assert_eq!(service.shared.get(), before);
    assert_eq!(
        service.secrets.get(ACCOUNT_KEY).unwrap().as_deref(),
        Some("saved-key")
    );
}

#[test]
fn failed_delete_keeps_its_card_for_a_retry() {
    let now = crate::runpod::unix_now();
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    let id = service
        .shared
        .change(|store| {
            *store = chat_store();
            Ok(chat_ask(store, "chat", AskKind::Delete, now))
        })
        .unwrap();
    let before = service.shared.get();
    let why = answer(&service, &id, true, || now, |_| Err("offline".into())).unwrap_err();
    assert_eq!(why, "offline");
    assert_eq!(service.shared.get(), before);
    answer(&service, &id, true, || now, |_| Ok(())).unwrap();
    assert!(service.shared.get().asks.is_empty());
}

#[test]
fn a_failed_store_write_keeps_cards_and_restores_a_forgotten_key() {
    let now = crate::runpod::unix_now();
    for kind in [
        AskKind::Extend,
        AskKind::Budget,
        AskKind::Together,
        AskKind::Delete,
        AskKind::Forget,
    ] {
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(dir.path());
        service.secrets.set(ACCOUNT_KEY, "saved-key").unwrap();
        *guard(&service.key) = Some("saved-key".into());
        let id = service
            .shared
            .change(|store| {
                *store = chat_store();
                Ok(chat_ask(store, "chat", kind, now))
            })
            .unwrap();
        let before = service.shared.get();
        std::fs::remove_file(&service.shared.path).unwrap();
        std::fs::create_dir(&service.shared.path).unwrap();
        assert!(
            answer(&service, &id, true, || now, |_| Ok(())).is_err(),
            "{kind:?}"
        );
        assert_eq!(service.shared.get(), before);
        assert_eq!(
            service.secrets.get(ACCOUNT_KEY).unwrap().as_deref(),
            Some("saved-key")
        );
        assert_eq!(guard(&service.key).as_deref(), Some("saved-key"));
    }
}

#[test]
fn waiting_for_the_click_lock_cannot_approve_an_expired_card() {
    let now = crate::runpod::unix_now();
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    let id = service
        .shared
        .change(|store| {
            *store = chat_store();
            Ok(chat_ask(store, "chat", AskKind::Budget, now))
        })
        .unwrap();
    let before = service.shared.get();
    let locked = guard(&service.clicks);
    let (entered, started) = mpsc::channel();
    let (read, clock_read) = mpsc::channel();
    std::thread::scope(|scope| {
        let approval = scope.spawn(|| {
            entered.send(()).unwrap();
            answer(
                &service,
                &id,
                true,
                || {
                    read.send(()).unwrap();
                    now + QUOTE_LIFE
                },
                |_| panic!("Not a delete"),
            )
        });
        started.recv_timeout(Duration::from_secs(3)).unwrap();
        assert!(clock_read.recv_timeout(Duration::from_millis(50)).is_err());
        drop(locked);
        assert!(approval.join().unwrap().unwrap_err().contains("expired"));
    });
    assert_eq!(service.shared.get(), before);
}

#[test]
fn spending_approval_needs_the_saved_secret_even_when_the_key_is_cached() {
    let now = crate::runpod::unix_now();
    for kind in [AskKind::Extend, AskKind::Budget, AskKind::Together] {
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(dir.path());
        *guard(&service.key) = Some("cached-key".into());
        let id = service
            .shared
            .change(|store| {
                *store = chat_store();
                Ok(chat_ask(store, "chat", kind, now))
            })
            .unwrap();
        let before = service.shared.get();
        assert!(answer(&service, &id, true, || now, |_| panic!("Not a delete")).is_err());
        assert_eq!(service.shared.get(), before);
    }
}

#[test]
fn a_successful_delete_is_recorded_even_if_its_card_was_pruned_during_the_call() {
    let now = crate::runpod::unix_now();
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    let id = service
        .shared
        .change(|store| {
            *store = chat_store();
            Ok(chat_ask(store, "chat", AskKind::Delete, now))
        })
        .unwrap();
    answer(
        &service,
        &id,
        true,
        || now,
        |_| {
            service.shared.change(|store| {
                store.prune(now + QUOTE_LIFE);
                Ok(())
            })
        },
    )
    .unwrap();
    let after = service.shared.get();
    assert!(after.asks.is_empty());
    assert!(after
        .volumes
        .iter()
        .all(|volume| volume.id.as_deref() != Some("vol")));
    assert_eq!(store::read(&service.shared.path).unwrap(), after);
}

#[test]
fn expired_short_cards_do_not_evict_a_valid_day_long_key_card() {
    let now = crate::runpod::unix_now();
    let mut store = chat_store();
    let key = chat_ask(&mut store, "key", AskKind::Key, now);
    for i in 0..15 {
        chat_ask(&mut store, &format!("budget{i}"), AskKind::Budget, now);
    }
    chat_ask(&mut store, "new", AskKind::Budget, now + QUOTE_LIFE);
    assert_eq!(store.asks.len(), 2);
    assert_eq!(store.asks[0].id, key);
}

#[test]
fn separate_runs_keep_their_extension_cards_in_the_same_chat() {
    let now = crate::runpod::unix_now();
    let mut store = chat_store();
    for id in ["one", "two"] {
        store.runs.push(Run::new(id.into(), card(id, 5.), now));
        assert!(
            !extend(&mut store, id, 10, 6., Some("chat"), now)
                .unwrap()
                .done
        );
    }
    assert_eq!(store.asks.len(), 2);
    assert_eq!(store.asks[0].run_id, "one");
    assert_eq!(store.asks[1].run_id, "two");
}

#[test]
fn spending_approval_rechecks_the_saved_secrets_account_and_keeps_the_card_on_failure() {
    let now = crate::runpod::unix_now();
    for kind in [AskKind::Extend, AskKind::Budget, AskKind::Together] {
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(dir.path());
        service.secrets.set(ACCOUNT_KEY, "new-key").unwrap();
        *guard(&service.key) = Some("cached-old-key".into());
        let id = service
            .shared
            .change(|store| {
                *store = chat_store();
                Ok(chat_ask(store, "chat", kind, now))
            })
            .unwrap();
        let before = service.shared.get();
        let why = crate::runpod::answer(
            &service,
            &id,
            true,
            || now,
            |_| Ok("elsewhere".into()),
            |_| panic!("Not a delete"),
            |_| false,
        )
        .unwrap_err();
        assert!(why.contains("another Runpod account"));
        assert_eq!(service.shared.get(), before);
        assert!(crate::runpod::answer(
            &service,
            &id,
            true,
            || now,
            |_| Err("offline".into()),
            |_| panic!("Not a delete"),
            |_| false,
        )
        .is_err());
        assert_eq!(service.shared.get(), before);
    }
}

#[test]
fn revoking_the_old_keys_budget_keeps_pending_cards_until_the_replacement_is_saved() {
    let now = crate::runpod::unix_now();
    let mut store = chat_store();
    store.set_budget(20., now).unwrap();
    let budget = chat_ask(&mut store, "budget", AskKind::Budget, now);
    let key = chat_ask(&mut store, "key", AskKind::Key, now);
    store.revoke_budget();
    assert!(store.budget.is_none());
    assert_eq!(
        store.asks.iter().map(|ask| &ask.id).collect::<Vec<_>>(),
        [&budget, &key]
    );
    store.clear_budget();
    store.change_account(Some("me".into()));
    assert!(store.asks.is_empty());
}

#[test]
fn saving_a_replacement_key_cancels_old_forget_cards_but_the_same_key_preserves_them() {
    let now = crate::runpod::unix_now();
    for changed in [false, true] {
        let mut store = chat_store();
        store.set_budget(20., now).unwrap();
        for kind in [
            AskKind::Budget,
            AskKind::Together,
            AskKind::Key,
            AskKind::Forget,
        ] {
            chat_ask(&mut store, "chat", kind, now);
        }
        store.key_saved("me".into(), changed);
        assert!(store.asks.iter().all(|ask| ask.kind != AskKind::Key));
        assert!(store.asks.iter().any(|ask| ask.kind == AskKind::Together));
        for kind in [AskKind::Budget, AskKind::Forget] {
            assert_eq!(store.asks.iter().any(|ask| ask.kind == kind), !changed);
        }
        assert_eq!(store.budget.is_some(), !changed);
    }
}

#[cfg(unix)]
#[test]
fn a_new_key_drops_the_old_keys_grants_before_it_is_stored() {
    let now = crate::runpod::unix_now();
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    service
        .shared
        .change(|store| {
            *store = chat_store();
            store.set_budget(20., now)?;
            for kind in [AskKind::Key, AskKind::Budget, AskKind::Forget] {
                chat_ask(store, "chat", kind, now);
            }
            Ok(())
        })
        .unwrap();
    let save = || {
        crate::runpod::save_key(
            &service,
            "rpa_new_key_2",
            |_| Ok((10., now, "me".into())),
            |_| false,
        )
    };
    let kinds = |store: &Store| store.asks.iter().map(|ask| ask.kind).collect::<Vec<_>>();

    // Nothing can be stored here. The old grants are gone already, never beside a new key.
    let secrets = dir.path().join("secrets");
    std::os::unix::fs::symlink(dir.path().join("missing"), &secrets).unwrap();
    assert!(save().is_err());
    let saved = store::read(&service.shared.path).unwrap();
    assert!(saved.budget.is_none());
    assert_eq!(kinds(&saved), [AskKind::Key, AskKind::Budget]);

    std::fs::remove_file(&secrets).unwrap();
    service.secrets.set(ACCOUNT_KEY, "rpa_old_key_1").unwrap();
    service
        .shared
        .change(|store| store.set_budget(20., now))
        .unwrap();
    save().unwrap();
    let saved = store::read(&service.shared.path).unwrap();
    assert!(saved.has_key && saved.budget.is_none());
    assert!(saved.asks.is_empty());
    assert_eq!(
        service.secrets.get(ACCOUNT_KEY).unwrap().as_deref(),
        Some("rpa_new_key_2")
    );
}

#[test]
fn forget_waits_for_an_unanswered_pod_while_the_key_still_works() {
    let now = crate::runpod::unix_now();
    for dead in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let service = test_service(dir.path());
        service.secrets.set(ACCOUNT_KEY, "the-key").unwrap();
        let id = service
            .shared
            .change(|store| {
                *store = chat_store();
                store.loose.push(Loose {
                    name: "late".into(),
                    run: "run".into(),
                    account: "me".into(),
                    until: now + 600,
                    nothing: false,
                    reserved_usd: None,
                    volume_id: None,
                });
                Ok(chat_ask(store, "chat", AskKind::Forget, now))
            })
            .unwrap();
        let result = crate::runpod::answer(
            &service,
            &id,
            true,
            || now,
            |_| Ok("me".into()),
            |_| panic!("Not a delete"),
            |_| dead,
        );
        assert_eq!(result.is_ok(), dead);
        assert_eq!(service.secrets.get(ACCOUNT_KEY).unwrap().is_none(), dead);
        assert_eq!(service.shared.get().has_key, !dead);
    }
}

#[test]
fn spending_less_waits_for_nothing() {
    let now = crate::runpod::unix_now();
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    service
        .shared
        .change(|store| {
            *store = chat_store();
            store.set_budget(20., now)
        })
        .unwrap();
    // A start holds the clicks while it reads prices, and the Keychain has no answer.
    let _start = guard(&service.clicks);
    for (kind, amount) in [(AskKind::Budget, 0.), (AskKind::Together, 10.)] {
        assert!(
            crate::runpod::agent_ask(&service, "chat", kind, Some(amount), None, || now)
                .unwrap()
                .done
        );
    }
    let store = service.shared.get();
    assert!(store.budget.is_none());
    assert_eq!(store.together_usd, 10.);
}

#[test]
fn a_delete_card_survives_a_restart_at_any_size() {
    let now = crate::runpod::unix_now();
    for size in 20..=400 {
        let mut store = chat_store();
        store.volumes[0].size_gb = size;
        chat_ask(&mut store, "chat", AskKind::Delete, now);
        let json = serde_json::to_string(&store).unwrap();
        let mut store: Store = serde_json::from_str(&json).unwrap();
        store.prune(now);
        assert_eq!(store.asks.len(), 1, "{size} GB");
    }
}

#[test]
fn a_delete_card_is_withdrawn_when_its_storage_details_change() {
    let now = crate::runpod::unix_now();
    for field in ["models", "name", "price"] {
        let mut store = chat_store();
        chat_ask(&mut store, "chat", AskKind::Delete, now);
        let volume = store.asks[0].volume.clone().unwrap();
        match field {
            "models" => store.volumes[0]
                .models
                .push("org/new-model@revision".into()),
            "name" => store.volumes[0].name = "Renamed storage".into(),
            _ => store.volumes[0].gb_month = 0.1,
        }
        assert!(store.check_delete(&volume).is_err());
        store.prune(now);
        assert!(store.asks.is_empty());
        assert_eq!(store.volumes.len(), 2);
    }
}

#[test]
fn non_key_agent_requests_need_the_saved_secret_even_if_the_store_and_cache_say_yes() {
    let now = crate::runpod::unix_now();
    let dir = tempfile::tempdir().unwrap();
    let service = test_service(dir.path());
    service
        .shared
        .change(|store| {
            *store = chat_store();
            store.set_budget(20., now)
        })
        .unwrap();
    *guard(&service.key) = Some("cached-key".into());
    let before = service.shared.get();
    for kind in [
        AskKind::Budget,
        AskKind::Together,
        AskKind::Delete,
        AskKind::Forget,
    ] {
        assert!(
            crate::runpod::agent_ask(&service, "chat", kind, Some(60.), Some("vol"), || now)
                .is_err()
        );
        assert_eq!(service.shared.get(), before);
    }
    let key = crate::runpod::agent_ask(&service, "chat", AskKind::Key, None, None, || now).unwrap();
    assert!(!key.done && key.ask_id.is_some());
    service.secrets.set(ACCOUNT_KEY, "saved-key").unwrap();
    assert!(
        crate::runpod::agent_ask(&service, "chat", AskKind::Budget, Some(0.), None, || now)
            .unwrap()
            .done
    );
    assert!(service.shared.get().budget.is_none());
    assert_eq!(
        service.secrets.get(ACCOUNT_KEY).unwrap().as_deref(),
        Some("saved-key")
    );
    assert_eq!(guard(&service.key).as_deref(), Some("cached-key"));
}
