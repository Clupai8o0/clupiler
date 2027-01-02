//! Several paid runs sharing the real store, dispatcher and command handlers.
use super::*;
use crate::runpod::{
    chat_use, endpoint, guard, no_run, provider_id, reserve, stop, stop_all, supervisor,
    tests::test_service, Service,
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
                assert!(
                    why.contains("$39.99") && why.contains("$20.00") && why.contains("Runpod page")
                );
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
    assert!(answer_ask(&mut store, "b", &ask, true, now).is_err());
    answer_ask(&mut store, "b", &other, true, now).unwrap();
    assert_eq!(store.together().left_usd, 0.99);
    assert!(answer_ask(&mut store, "a", &ask, true, now).is_err());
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
