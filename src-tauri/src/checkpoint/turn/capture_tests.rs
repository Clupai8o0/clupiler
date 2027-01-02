use super::*;
use std::sync::mpsc;
use std::time::Duration;

#[test]
fn twenty_chats_in_one_repo_save_both_snapshots_and_stay_shared() {
    let f = Fixture::new();
    let f = &f;
    let chats: Vec<_> = (0..20).map(|n| format!("chat-{n}")).collect();
    std::thread::scope(|scope| {
        for chat in &chats {
            scope.spawn(move || f.store.begin_turn_apart(chat, f.cwd(), "one", None).unwrap());
        }
    });
    f.write("a.txt", "changed\n");
    std::thread::scope(|scope| {
        for chat in &chats {
            scope.spawn(move || f.store.finish_turn_apart(chat, f.cwd(), "one").unwrap());
        }
    });
    for chat in &chats {
        let saved = f.store.saved_turn(chat, "one").unwrap().turn;
        assert!(saved.shared && saved.finished_at.is_some());
        assert!(saved.before.is_some() && saved.after.is_some());
        assert_ne!(saved.before, saved.after);
    }
}

#[test]
fn failed_snapshots_keep_the_error_in_review_and_history() {
    for side in ["before", "after"] {
        let f = Fixture::new();
        let repo = f.repo.clone();
        f.store.on_capture(move |_, which| {
            if which == side {
                run_git(&repo, &["config", "core.sparseCheckout", "true"]).unwrap();
            }
        });
        let start = f.store.begin_turn_apart("a", f.cwd(), "one", None);
        assert_eq!(start.is_err(), side == "before");
        let dir = f.store.session_dir("a");
        if let Err(error) = start {
            let active = read_review(&dir).unwrap().unwrap().active.unwrap();
            assert_eq!(active.error, Some(error));
            assert!(active.before.is_none());
        }
        let error = f.store.finish_turn_apart("a", f.cwd(), "one").unwrap_err();
        assert!(error.contains("sparse"));
        let review = read_review(&dir).unwrap().unwrap();
        assert!(review.active.is_none());
        assert_eq!(review.latest.unwrap().error.as_ref(), Some(&error));
        let saved = f.store.saved_turn("a", "one").unwrap().turn;
        assert_eq!(saved.error, Some(error));
        assert!(saved.finished_at.is_some() && saved.after.is_none());
    }
}

#[test]
fn continue_records_edits_on_the_interrupted_turn_before_reusing_its_baseline() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    f.write("a.txt", "before reload\n");
    f.store
        .begin_turn_apart("a", f.cwd(), "two", Some(&["a.txt".into()]))
        .unwrap();
    let previous = f.store.saved_turn("a", "one").unwrap().turn;
    let active = f.store.saved_turn("a", "two").unwrap().turn;
    assert!(previous.after.is_some() && previous.edited.contains("a.txt"));
    assert_eq!(active.edited, previous.edited);
    assert_eq!(active.continued_from.as_deref(), Some("one"));
    assert_eq!(active.before, previous.before);
    assert!(active.before.is_some());
}

#[test]
fn both_snapshots_keep_edits_and_dismissals_made_while_git_runs() {
    let f = Fixture::new();
    let dir = f.store.session_dir("a");
    f.store.on_capture(move |_, side| {
        let mut review = read_review(&dir).unwrap().unwrap();
        let turn = review.active.as_mut().unwrap();
        turn.edited.insert(format!("{side}.txt"));
        turn.dismissed.insert(format!("skip-{side}.txt"));
        write_review(&dir, &review).unwrap();
    });
    f.store.begin_turn_apart("a", f.cwd(), "one", None).unwrap();
    f.store.finish_turn_apart("a", f.cwd(), "one").unwrap();
    let saved = f.store.saved_turn("a", "one").unwrap().turn;
    for side in ["before", "after"] {
        assert!(saved.edited.contains(&format!("{side}.txt")));
        assert!(saved.dismissed.contains(&format!("skip-{side}.txt")));
    }
}

fn during_snapshot(f: &Fixture, side: &'static str, operation: impl FnOnce()) {
    let (started, entered) = mpsc::channel();
    let (release, held) = mpsc::channel();
    let held = Mutex::new(held);
    let wait = Duration::from_secs(20);
    f.store.on_capture(move |session, which| {
        if session == "a" && which == side {
            started.send(()).unwrap();
            held.lock().unwrap().recv_timeout(wait).unwrap();
        }
    });
    std::thread::scope(|scope| {
        let slow = scope.spawn(|| match side {
            "before" => f.store.begin_turn_apart("a", f.cwd(), "one", None),
            "after" => f.store.finish_turn_apart("a", f.cwd(), "one"),
            _ => unreachable!(),
        });
        entered.recv_timeout(wait).unwrap();
        operation();
        release.send(()).unwrap();
        slow.join().unwrap().unwrap();
    });
}

#[test]
fn rewind_protects_a_chat_that_started_while_the_baseline_was_being_read() {
    let f = Fixture::new();
    f.write("b.txt", "their first draft\n");
    during_snapshot(&f, "before", || {
        f.store.begin_turn_apart("b", f.cwd(), "two", None).unwrap();
        f.write("b.txt", "their temporary draft\n");
    });
    f.write("b.txt", "their first draft\n");
    f.store.finish_turn_apart("b", f.cwd(), "two").unwrap();
    f.store.finish_turn_apart("a", f.cwd(), "one").unwrap();

    let error = f.store.rewind("a", f.cwd(), "one", false).unwrap_err();
    assert!(error.ends_with("[chats:b]"), "{error}");
    assert_eq!(std::fs::read(f.repo.join("b.txt")).unwrap(), b"their first draft\n");
}

#[test]
fn overlapping_turns_that_put_the_file_back_do_not_block_rewind() {
    let f = Fixture::new();
    during_snapshot(&f, "before", || {
        f.store.begin_turn_apart("b", f.cwd(), "first", None).unwrap();
        f.write("a.txt", "temporary draft\n");
        f.write("delete.txt", "temporary draft\n");
        f.store.finish_turn_apart("b", f.cwd(), "first").unwrap();
        f.write("delete.txt", "manual change between turns\n");
        f.store.begin_turn_apart("b", f.cwd(), "second", None).unwrap();
        f.write("a.txt", "original\n");
        f.write("delete.txt", "remove me\n");
        f.store.finish_turn_apart("b", f.cwd(), "second").unwrap();
    });
    f.write("a.txt", "my edit\n");
    f.write("delete.txt", "my edit\n");
    f.store.finish_turn_apart("a", f.cwd(), "one").unwrap();
    f.store.rewind("a", f.cwd(), "one", false).unwrap();
    assert_eq!(std::fs::read(f.repo.join("a.txt")).unwrap(), b"original\n");
    assert_eq!(std::fs::read(f.repo.join("delete.txt")).unwrap(), b"remove me\n");
}

#[test]
fn a_retry_in_a_linked_worktree_keeps_its_baseline_ref() {
    let f = Fixture::new();
    let linked = f.dir.join("linked");
    let cwd = linked.to_str().unwrap();
    run_git(&f.repo, &["worktree", "add", "-b", "linked", cwd]).unwrap();
    f.write("a.txt", "only in the first checkout\n");
    during_snapshot(&f, "before", || {
        f.store.exclusive(|store| store.begin_turn("a", cwd, "one")).unwrap();
    });
    let active = f.store.saved_turn("a", "one").unwrap().turn;
    let reference = turn_ref("a", "one", "before");
    let oid = run_git(&linked, &["rev-parse", "--verify", &reference]).unwrap();
    assert_eq!(String::from_utf8_lossy(&oid).trim(), active.before.unwrap());
}

#[test]
fn cleanup_accepts_a_ref_already_replaced_by_continue() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    f.write("a.txt", "change\n");
    f.store.finish_turn("a", f.cwd(), "one").unwrap();
    let saved = f.store.saved_turn("a", "one").unwrap().turn;
    let reference = turn_ref("a", "one", "after");
    discard_snapshot(&f.repo, &reference, &saved.before.unwrap(), saved.after.as_deref()).unwrap();
}

#[test]
fn a_finish_during_a_pending_baseline_can_be_retried() {
    let f = Fixture::new();
    during_snapshot(&f, "before", || {
        let early = f.store.exclusive(|store| store.finish_turn("a", f.cwd(), "one"));
        assert!(early.is_err());
    });
    f.store.finish_turn_apart("a", f.cwd(), "one").unwrap();
    let saved = f.store.saved_turn("a", "one").unwrap().turn;
    assert!(saved.before.is_some() && saved.after.is_some());
}

#[test]
fn a_same_id_retry_keeps_the_end_ref_in_saved_history() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    during_snapshot(&f, "after", || {
        f.store.exclusive(|store| store.begin_turn("a", f.cwd(), "one")).unwrap();
        f.write("a.txt", "after retry\n");
    });
    let path = f.store.session_dir("a").join("turns/one.json");
    let saved: SavedTurn = read_json(&path).unwrap();
    let reference = turn_ref("a", "one", "after");
    let oid = run_git(&f.repo, &["rev-parse", "--verify", &reference]).unwrap();
    assert_eq!(String::from_utf8_lossy(&oid).trim(), saved.turn.after.unwrap());
}

#[test]
fn a_late_finish_keeps_the_snapshot_already_saved_by_continue() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    f.write("a.txt", "before continue\n");
    during_snapshot(&f, "after", || {
        f.store.exclusive(|store| store.begin_turn("a", f.cwd(), "two")).unwrap();
        f.write("a.txt", "after continue\n");
    });
    let saved = f.store.saved_turn("a", "one").unwrap().turn;
    let reference = turn_ref("a", "one", "after");
    let oid = run_git(&f.repo, &["rev-parse", "--verify", &reference]).unwrap();
    assert_eq!(String::from_utf8_lossy(&oid).trim(), saved.after.unwrap());
    assert_eq!(f.store.saved_turn("a", "two").unwrap().turn.id, "two");
}

#[test]
fn a_replaced_baseline_does_not_attach_to_the_new_turn_or_leave_a_ref() {
    let f = Fixture::new();
    during_snapshot(&f, "before", || {
        f.store.exclusive(|store| store.begin_turn("a", f.cwd(), "two")).unwrap();
    });
    let review = read_review(&f.store.session_dir("a")).unwrap().unwrap();
    let active = review.active.unwrap();
    assert_eq!(active.id, "two");
    assert!(active.before.is_some());
    let old = turn_ref("a", "one", "before");
    assert!(run_git(&f.repo, &["rev-parse", "--verify", &old]).is_err());
}

#[test]
fn duplicate_finishes_do_not_replace_or_delete_the_saved_ref() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    let (started, entered) = mpsc::channel();
    let (release, held) = mpsc::channel();
    let held = Mutex::new(held);
    f.store.on_capture(move |_, _| {
        started.send(()).unwrap();
        held.lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(20))
            .unwrap();
    });
    std::thread::scope(|scope| {
        let finish = || f.store.finish_turn_apart("a", f.cwd(), "one");
        let first = scope.spawn(finish);
        entered.recv_timeout(Duration::from_secs(20)).unwrap();
        let duplicate = scope.spawn(finish);
        let second_capture = entered.recv_timeout(Duration::from_millis(400)).is_ok();
        release.send(()).unwrap();
        if second_capture {
            release.send(()).unwrap();
        }
        first.join().unwrap().unwrap();
        duplicate.join().unwrap().unwrap();
        assert!(!second_capture);
    });
    let saved = f.store.saved_turn("a", "one").unwrap().turn;
    let reference = turn_ref("a", "one", "after");
    let oid = run_git(&f.repo, &["rev-parse", "--verify", &reference]).unwrap();
    assert_eq!(String::from_utf8_lossy(&oid).trim(), saved.after.unwrap());
}
