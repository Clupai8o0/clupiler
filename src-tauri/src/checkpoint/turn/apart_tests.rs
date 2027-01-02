//! Many chats in one folder start and end turns close together. A snapshot
//! is several Git runs, so it must not hold up every other chat's snapshot.
use super::*;
use std::sync::mpsc;
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(20);

/// Holds one chat's snapshot open, after the store has let go of its lock and
/// before Git runs. Returns "it started" and "let it go on".
fn hold(
    f: &Fixture,
    session: &'static str,
    side: &'static str,
) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let entered_tx = Mutex::new(entered_tx);
    let release_rx = Mutex::new(release_rx);
    f.store.on_capture(move |s, which| {
        if s == session && which == side {
            entered_tx.lock().unwrap().send(()).unwrap();
            let _ = release_rx.lock().unwrap().recv_timeout(WAIT);
        }
    });
    (entered_rx, release_tx)
}

fn begin(f: &Fixture, session: &'static str, id: &'static str) -> mpsc::Receiver<Result<(), String>> {
    let (tx, rx) = mpsc::channel();
    let (store, cwd) = (f.store.clone(), f.cwd().to_string());
    std::thread::spawn(move || {
        let _ = tx.send(store.begin_turn_apart(session, &cwd, id, None));
    });
    rx
}

fn finish(f: &Fixture, session: &'static str, id: &'static str) -> mpsc::Receiver<Result<(), String>> {
    let (tx, rx) = mpsc::channel();
    let (store, cwd) = (f.store.clone(), f.cwd().to_string());
    std::thread::spawn(move || {
        let _ = tx.send(store.finish_turn_apart(session, &cwd, id));
    });
    rx
}

fn review(f: &Fixture, session: &str) -> TurnReview {
    read_review(&f.store.session_dir(session)).unwrap().unwrap()
}

#[test]
fn a_slow_end_snapshot_does_not_hold_up_another_chat() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    f.store.begin_turn("b", f.cwd(), "one").unwrap();
    f.write("a.txt", "changed\n");
    let (entered, release) = hold(&f, "a", "after");
    let slow = finish(&f, "a", "one");
    entered.recv_timeout(WAIT).expect("a's end snapshot never started");

    finish(&f, "b", "one")
        .recv_timeout(WAIT)
        .expect("b's end waited for a's snapshot")
        .unwrap();
    // The store's own reads are not held up either.
    let (tx, rx) = mpsc::channel();
    let store = f.store.clone();
    std::thread::spawn(move || {
        let _ = tx.send(store.exclusive(|store| store.turns("b")).map(|turns| turns.len()));
    });
    assert_eq!(rx.recv_timeout(WAIT).expect("a read waited for a's snapshot"), Ok(1));
    assert!(review(&f, "b").latest.unwrap().after.is_some());
    // Until its snapshot lands, a still counts as working in this folder.
    assert!(review(&f, "a").active.is_some());

    release.send(()).unwrap();
    slow.recv_timeout(WAIT).unwrap().unwrap();
    let a = review(&f, "a");
    assert!(a.active.is_none());
    assert!(a.latest.unwrap().after.is_some());
}

#[test]
fn a_slow_start_snapshot_does_not_hold_up_another_chat() {
    let f = Fixture::new();
    let (entered, release) = hold(&f, "a", "before");
    let slow = begin(&f, "a", "one");
    entered.recv_timeout(WAIT).expect("a's start snapshot never started");

    begin(&f, "b", "one")
        .recv_timeout(WAIT)
        .expect("b's start waited for a's snapshot")
        .unwrap();
    finish(&f, "b", "one")
        .recv_timeout(WAIT)
        .expect("b's end waited for a's snapshot")
        .unwrap();
    // a was already known to be working here when b started.
    assert!(review(&f, "b").latest.unwrap().shared);

    release.send(()).unwrap();
    slow.recv_timeout(WAIT).unwrap().unwrap();
    let a = review(&f, "a").active.unwrap();
    assert!(a.before.is_some());
    // b's start marked a as sharing the folder while a's snapshot ran.
    assert!(a.shared);
}

#[test]
fn a_chat_marked_shared_during_its_end_snapshot_stays_shared() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    assert!(!review(&f, "a").active.unwrap().shared);
    let (entered, release) = hold(&f, "a", "after");
    let slow = finish(&f, "a", "one");
    entered.recv_timeout(WAIT).expect("a's end snapshot never started");

    f.store.begin_turn_apart("b", f.cwd(), "one", None).unwrap();

    release.send(()).unwrap();
    slow.recv_timeout(WAIT).unwrap().unwrap();
    let a = review(&f, "a");
    assert!(a.active.is_none(), "the finished turn came back as running");
    assert!(a.latest.unwrap().shared);
    let b = review(&f, "b").active.expect("b's running turn was lost");
    assert!(b.shared);
}

#[test]
fn files_reported_during_an_end_snapshot_are_kept() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    f.write("a.txt", "changed\n");
    let (entered, release) = hold(&f, "a", "after");
    let slow = finish(&f, "a", "one");
    entered.recv_timeout(WAIT).expect("a's end snapshot never started");

    f.store
        .exclusive(|store| store.capture_turn_paths("a", f.cwd(), &["a.txt".into()]))
        .unwrap();

    release.send(()).unwrap();
    slow.recv_timeout(WAIT).unwrap().unwrap();
    assert!(review(&f, "a").latest.unwrap().edited.contains("a.txt"));
}

#[test]
fn a_chat_forgotten_during_its_end_snapshot_is_not_brought_back() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    let (entered, release) = hold(&f, "a", "after");
    let slow = finish(&f, "a", "one");
    entered.recv_timeout(WAIT).expect("a's end snapshot never started");

    f.store.exclusive(|store| store.forget("a")).unwrap();

    release.send(()).unwrap();
    let _ = slow.recv_timeout(WAIT).unwrap();
    assert!(!f.store.session_dir("a").exists());
    assert!(
        run_git(&f.repo, &["rev-parse", "--verify", "--quiet", &turn_ref("a", "one", "after")]).is_err(),
        "a snapshot nothing points to was left in the repository",
    );
}

#[test]
fn a_chat_forgotten_while_it_continues_is_not_brought_back() {
    let f = Fixture::new();
    // A reload cut turn one short, so Continue takes its end snapshot first.
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    let (entered, release) = hold(&f, "a", "after");
    let slow = begin(&f, "a", "two");
    entered
        .recv_timeout(WAIT)
        .expect("the interrupted turn's end snapshot never started");

    f.store.exclusive(|store| store.forget("a")).unwrap();

    release.send(()).unwrap();
    let _ = slow.recv_timeout(WAIT).unwrap();
    assert!(
        !f.store.session_dir("a").exists(),
        "a deleted chat got a new running turn, which would mark other chats as sharing its folder",
    );
    for (turn, side) in [("one", "after"), ("two", "before")] {
        assert!(
            run_git(&f.repo, &["rev-parse", "--verify", "--quiet", &turn_ref("a", turn, side)]).is_err(),
            "a snapshot nothing points to was left in the repository",
        );
    }
}

#[test]
fn a_chat_forgotten_as_it_starts_to_continue_is_not_brought_back() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    // The chat is deleted right after Continue has read its interrupted turn.
    let (entered, release) = hold(&f, "a", "found");
    let slow = begin(&f, "a", "two");
    entered
        .recv_timeout(WAIT)
        .expect("Continue never looked for the interrupted turn");

    f.store.exclusive(|store| store.forget("a")).unwrap();

    release.send(()).unwrap();
    let _ = slow.recv_timeout(WAIT).unwrap();
    assert!(
        !f.store.session_dir("a").exists(),
        "a deleted chat got a new running turn, which would mark other chats as sharing its folder",
    );
    for (turn, side) in [("one", "after"), ("two", "before")] {
        assert!(
            run_git(&f.repo, &["rev-parse", "--verify", "--quiet", &turn_ref("a", turn, side)]).is_err(),
            "a snapshot nothing points to was left in the repository",
        );
    }
}

#[test]
fn a_turn_run_while_another_chat_continues_is_seen_by_it() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    // Right after the interrupted turn's end is saved, another chat runs a whole turn.
    let (entered, release) = hold(&f, "a", "ended");
    let slow = begin(&f, "a", "two");
    entered
        .recv_timeout(WAIT)
        .expect("the interrupted turn's end was never saved");

    begin(&f, "b", "one").recv_timeout(WAIT).unwrap().unwrap();
    f.write("b.txt", "b's work\n");
    finish(&f, "b", "one").recv_timeout(WAIT).unwrap().unwrap();

    release.send(()).unwrap();
    slow.recv_timeout(WAIT).unwrap().unwrap();
    let two = review(&f, "a").active.expect("the continued turn is not running");
    assert!(
        two.shared,
        "an Undo of the continued turn would take the other chat's work with it",
    );
    assert!(review(&f, "b").latest.unwrap().shared);
}

#[test]
fn a_rewind_waits_for_a_running_snapshot() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    f.write("a.txt", "one\n");
    f.store.finish_turn("a", f.cwd(), "one").unwrap();
    f.store.begin_turn("a", f.cwd(), "two").unwrap();
    f.write("a.txt", "two\n");
    let (entered, release) = hold(&f, "a", "after");
    let slow = finish(&f, "a", "two");
    entered.recv_timeout(WAIT).expect("the end snapshot never started");

    let (tx, rewound) = mpsc::channel();
    let (store, cwd) = (f.store.clone(), f.cwd().to_string());
    std::thread::spawn(move || {
        let result = store.exclusive_changing_files(|store| store.rewind("a", &cwd, "one", false));
        let _ = tx.send(result.map(|_| ()));
    });
    assert!(
        rewound.recv_timeout(Duration::from_millis(400)).is_err(),
        "a rewind changed files while a snapshot was reading them",
    );
    assert_eq!(std::fs::read_to_string(f.repo.join("a.txt")).unwrap(), "two\n");

    release.send(()).unwrap();
    slow.recv_timeout(WAIT).unwrap().unwrap();
    rewound
        .recv_timeout(WAIT)
        .expect("the rewind never ran")
        .expect("the rewind failed once the snapshot was done");
    assert_ne!(
        std::fs::read_to_string(f.repo.join("a.txt")).unwrap_or_default(),
        "two\n",
        "the rewind left the later turn's file in place",
    );
    // The snapshot holds the file as the turn left it, not a half-rewound folder.
    let after = f
        .store
        .exclusive(|store| store.saved_turn("a", "two"))
        .unwrap()
        .turn
        .after
        .unwrap();
    let text = run_git(&f.repo, &["show", &format!("{after}:a.txt")]).unwrap();
    assert_eq!(String::from_utf8_lossy(&text), "two\n");
}

#[test]
fn a_snapshot_waits_for_a_running_rewind() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    let (tx, held) = mpsc::channel();
    let (go, wait) = mpsc::channel::<()>();
    let store = f.store.clone();
    std::thread::spawn(move || {
        let _ = store.exclusive_changing_files(|_| {
            tx.send(()).unwrap();
            let _ = wait.recv_timeout(WAIT);
            Ok(())
        });
    });
    held.recv_timeout(WAIT).unwrap();

    let ending = finish(&f, "a", "one");
    assert!(
        ending.recv_timeout(Duration::from_millis(400)).is_err(),
        "a snapshot read the folder while files were being changed",
    );

    go.send(()).unwrap();
    ending.recv_timeout(WAIT).unwrap().unwrap();
    assert!(review(&f, "a").latest.unwrap().after.is_some());
}

#[test]
fn continuing_an_interrupted_turn_does_not_hold_up_another_chat() {
    let f = Fixture::new();
    // A reload cut turn one short: it has a start snapshot and no end.
    f.store.begin_turn("a", f.cwd(), "one").unwrap();
    f.store.begin_turn("b", f.cwd(), "one").unwrap();
    f.write("a.txt", "changed\n");
    // Continue first takes the end snapshot the old turn never got.
    let (entered, release) = hold(&f, "a", "after");
    let slow = begin(&f, "a", "two");
    entered
        .recv_timeout(WAIT)
        .expect("the interrupted turn's end snapshot ran inside the store's lock");

    finish(&f, "b", "one")
        .recv_timeout(WAIT)
        .expect("b's end waited for a's Continue")
        .unwrap();
    // A file reported while that snapshot runs belongs to the continued turn too.
    f.store
        .exclusive(|store| store.capture_turn_paths("a", f.cwd(), &["a.txt".into()]))
        .unwrap();

    release.send(()).unwrap();
    slow.recv_timeout(WAIT).unwrap().unwrap();
    let a = review(&f, "a");
    let two = a.active.expect("the continued turn is not running");
    assert_eq!(two.id, "two");
    assert_eq!(two.continued_from.as_deref(), Some("one"));
    // It still rewinds to where the interrupted turn began.
    assert_eq!(two.before, a.latest.as_ref().and_then(|one| one.before.clone()));
    assert!(two.before.is_some());
    assert!(two.shared);
    assert!(two.edited.contains("a.txt"));
    assert!(a.latest.unwrap().after.is_some());
}
