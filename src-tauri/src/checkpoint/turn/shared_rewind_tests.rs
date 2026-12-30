//! Rewind and its Undo in a folder two chats share: neither may take away
//! work another chat finished there and has not committed yet.
use super::*;

fn read(f: &Fixture, path: &str) -> String {
    std::fs::read_to_string(f.repo.join(path)).unwrap()
}

fn turn(f: &Fixture, session: &str, id: &str, files: &[(&str, &str)]) {
    f.store.begin_turn(session, f.cwd(), id).unwrap();
    for (path, text) in files {
        f.write(path, text);
    }
    f.store.finish_turn(session, f.cwd(), id).unwrap();
}

/// A refused rewind must not leave an undo point or its Git refs behind.
fn assert_no_undo_points(f: &Fixture, session: &str) {
    let dir = f.dir.join("checkpoints").join(session).join("rewinds");
    let saved = std::fs::read_dir(&dir).map_or(0, |entries| entries.count());
    assert_eq!(saved, 0, "a refused rewind left an undo point");
    let refs = run_git(
        &f.repo,
        &[
            "for-each-ref",
            "--format=%(refname)",
            "refs/monocode/rewinds/",
        ],
    )
    .unwrap();
    assert!(refs.is_empty(), "{}", String::from_utf8_lossy(&refs));
}

fn assert_refused_for(error: &str, chats: &str) {
    assert!(error.contains("another chat"), "{error}");
    assert!(error.ends_with(&format!("[chats:{chats}]")), "{error}");
}

#[test]
fn rewind_refuses_when_another_chat_changed_files_since_the_turn() {
    let f = Fixture::new();
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    f.store.begin_turn("other", f.cwd(), "theirs").unwrap();
    f.write("b.txt", "their new file\n");
    std::fs::remove_file(f.repo.join("delete.txt")).unwrap();
    f.store.finish_turn("other", f.cwd(), "theirs").unwrap();

    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    assert_refused_for(&error, "other");
    assert_eq!(read(&f, "a.txt"), "my turn\n");
    assert_eq!(read(&f, "b.txt"), "their new file\n");
    assert!(!f.repo.join("delete.txt").exists());
    assert_no_undo_points(&f, "mine");
}

#[test]
fn rewind_refuses_when_this_chat_later_edited_on_top_of_the_other_chats_work() {
    let f = Fixture::new();
    turn(&f, "mine", "one", &[("a.txt", "my first turn\n")]);
    turn(
        &f,
        "other",
        "theirs",
        &[("a.txt", "my first turn\ntheir line\n")],
    );
    turn(
        &f,
        "mine",
        "two",
        &[("a.txt", "my first turn\ntheir line\nmy second turn\n")],
    );

    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    assert_refused_for(&error, "other");
    assert_eq!(
        read(&f, "a.txt"),
        "my first turn\ntheir line\nmy second turn\n"
    );
    assert_no_undo_points(&f, "mine");
}

#[test]
fn rewind_names_every_blocking_chat_once_in_a_stable_order() {
    let f = Fixture::new();
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    turn(&f, "zeta", "z1", &[("z.txt", "zeta\n")]);
    turn(&f, "alpha", "a1", &[("b.txt", "alpha\n")]);
    turn(&f, "alpha", "a2", &[("c.txt", "alpha again\n")]);

    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    assert_refused_for(&error, "alpha,zeta");
}

#[test]
fn rewind_goes_ahead_once_the_other_chats_work_is_committed_and_keeps_the_commit() {
    let f = Fixture::new();
    run_git(&f.repo, &["checkout", "-b", "mc/shared"]).unwrap();
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    f.write("a.txt", "my turn\n");
    run_git(&f.repo, &["commit", "-am", "my turn"]).unwrap();
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();
    turn(&f, "other", "theirs", &[("b.txt", "their new file\n")]);

    // Uncommitted: refused, even though the branch is this chat's own.
    assert!(f.store.rewind("mine", f.cwd(), "one", true).is_err());
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "their work"]).unwrap();
    let head = run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap();

    // Committed: the files go back, but the branch keeps the other chat's commit.
    let result = f.store.rewind("mine", f.cwd(), "one", true).unwrap();
    assert!(!result.head_moved);
    assert_eq!(run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(read(&f, "a.txt"), "original\n");
    assert_eq!(
        run_git(&f.repo, &["show", "HEAD:b.txt"]).unwrap(),
        b"their new file\n"
    );
}

#[test]
fn rewind_is_not_blocked_by_work_it_keeps_or_by_other_folders() {
    let f = Fixture::new();
    // Finished before this chat's turn began: already in the baseline.
    turn(&f, "other", "earlier", &[("b.txt", "their earlier work\n")]);
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    // A later turn that changed nothing, and one that only touched a file
    // this rewind leaves alone because it is outside this chat's folder.
    turn(&f, "other", "noop", &[]);
    let app = f.repo.join("app");
    let lib = f.repo.join("lib");
    std::fs::create_dir_all(&app).unwrap();
    std::fs::create_dir_all(&lib).unwrap();
    f.store
        .begin_turn("nested", app.to_str().unwrap(), "n1")
        .unwrap();
    f.write("app/main.txt", "nested chat\n");
    f.store
        .finish_turn("nested", app.to_str().unwrap(), "n1")
        .unwrap();
    f.store
        .begin_turn("sibling", lib.to_str().unwrap(), "s1")
        .unwrap();
    f.write("lib/lib.txt", "sibling chat\n");
    f.store
        .finish_turn("sibling", lib.to_str().unwrap(), "s1")
        .unwrap();

    // The sibling folder's chat never blocks a rewind inside app/.
    f.store
        .rewind("nested", app.to_str().unwrap(), "n1", false)
        .unwrap();
    assert!(!app.join("main.txt").exists());
    assert_eq!(read(&f, "lib/lib.txt"), "sibling chat\n");
    assert_eq!(read(&f, "b.txt"), "their earlier work\n");
}

#[test]
fn rewind_undo_refuses_when_another_chat_changed_files_after_the_rewind() {
    let f = Fixture::new();
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    let undo = f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    assert_eq!(read(&f, "a.txt"), "original\n");
    turn(&f, "other", "theirs", &[("a.txt", "their turn\n")]);

    let error = f
        .store
        .rewind_undo("mine", f.cwd(), &undo.undo_id)
        .unwrap_err();
    assert_refused_for(&error, "other");
    assert_eq!(read(&f, "a.txt"), "their turn\n");
    // The original undo point is still there for later.
    assert!(f
        .dir
        .join("checkpoints/mine/rewinds")
        .join(format!("{}.json", undo.undo_id))
        .exists());

    run_git(&f.repo, &["commit", "-am", "their work"]).unwrap();
    f.store.rewind_undo("mine", f.cwd(), &undo.undo_id).unwrap();
    assert_eq!(read(&f, "a.txt"), "my turn\n");
}

#[test]
fn turns_that_ran_at_once_cannot_be_told_apart_so_rewind_refuses() {
    // Both turns ran at once, so each recording holds both chats' writes.
    // This chat reported writing a.txt, then the other chat changed it with a
    // shell command (which reports nothing) before this chat's turn finished.
    let f = Fixture::new();
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    f.store.begin_turn("other", f.cwd(), "theirs").unwrap();
    f.write("a.txt", "my turn\n");
    f.store.capture("mine", f.cwd(), &["a.txt".into()]).unwrap();
    f.write("a.txt", "my turn\ntheir shell edit\n");
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();
    f.store.finish_turn("other", f.cwd(), "theirs").unwrap();
    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    assert_refused_for(&error, "other");
    assert_eq!(read(&f, "a.txt"), "my turn\ntheir shell edit\n");

    // Each chat reported its own file.
    let f = Fixture::new();
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    f.store.begin_turn("other", f.cwd(), "theirs").unwrap();
    f.write("a.txt", "my turn\n");
    f.store.capture("mine", f.cwd(), &["a.txt".into()]).unwrap();
    f.write("b.txt", "their turn\n");
    f.store
        .capture("other", f.cwd(), &["b.txt".into()])
        .unwrap();
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();
    f.store.finish_turn("other", f.cwd(), "theirs").unwrap();
    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    assert_refused_for(&error, "other");
    assert_eq!(read(&f, "b.txt"), "their turn\n");

    // Nobody reported the write.
    let f = Fixture::new();
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    f.store.begin_turn("other", f.cwd(), "theirs").unwrap();
    f.write("a.txt", "written by a shell command\n");
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();
    f.store.finish_turn("other", f.cwd(), "theirs").unwrap();
    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    assert_refused_for(&error, "other");
    assert_eq!(read(&f, "a.txt"), "written by a shell command\n");

    // Committing settles it, as the message says.
    run_git(&f.repo, &["commit", "-am", "keep it"]).unwrap();
    f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    assert_eq!(read(&f, "a.txt"), "original\n");
}

#[test]
fn a_turn_whose_recording_failed_still_blocks() {
    let break_recording = |f: &Fixture, fields: &[&str]| {
        let path = f.dir.join("checkpoints/other/turns/theirs.json");
        let mut saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        for field in fields {
            saved["turn"][field] = serde_json::Value::Null;
        }
        saved["turn"]["error"] = "the snapshot failed".into();
        std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
    };

    // The closing snapshot failed: everything since the turn began may be its work.
    let f = Fixture::new();
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    turn(&f, "other", "theirs", &[("b.txt", "their new file\n")]);
    break_recording(&f, &["after"]);
    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    assert_refused_for(&error, "other");
    assert_eq!(read(&f, "b.txt"), "their new file\n");
    assert_no_undo_points(&f, "mine");

    // Nothing was recorded at all.
    let f = Fixture::new();
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    turn(&f, "other", "theirs", &[("b.txt", "their new file\n")]);
    break_recording(&f, &["before", "after"]);
    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    assert_refused_for(&error, "other");
    assert_eq!(read(&f, "b.txt"), "their new file\n");
}

#[test]
fn a_turn_that_only_committed_still_keeps_its_commit() {
    let f = Fixture::new();
    run_git(&f.repo, &["checkout", "-b", "mc/shared"]).unwrap();
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    // The other chat changes no file: it commits what is already there.
    f.store.begin_turn("other", f.cwd(), "theirs").unwrap();
    run_git(&f.repo, &["commit", "-am", "their commit"]).unwrap();
    f.store.finish_turn("other", f.cwd(), "theirs").unwrap();
    let head = run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap();

    let result = f.store.rewind("mine", f.cwd(), "one", true).unwrap();
    assert!(!result.head_moved);
    assert_eq!(run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(read(&f, "a.txt"), "original\n");
    assert_eq!(
        run_git(&f.repo, &["show", "HEAD:a.txt"]).unwrap(),
        b"my turn\n"
    );
}

#[test]
fn rewind_undo_keeps_what_another_chat_staged_since() {
    let f = Fixture::new();
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    let undo = f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    // Staged, then taken out of the folder again: no snapshot shows it.
    f.store.begin_turn("other", f.cwd(), "theirs").unwrap();
    f.write("b.txt", "staged only\n");
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    std::fs::remove_file(f.repo.join("b.txt")).unwrap();
    f.store.finish_turn("other", f.cwd(), "theirs").unwrap();

    f.store.rewind_undo("mine", f.cwd(), &undo.undo_id).unwrap();
    assert_eq!(read(&f, "a.txt"), "my turn\n");
    assert_eq!(
        run_git(&f.repo, &["show", ":b.txt"]).unwrap(),
        b"staged only\n"
    );
}

#[test]
fn rewind_undo_keeps_what_a_chat_in_a_sibling_folder_staged_since() {
    // The staging area belongs to the whole repository, not to one folder.
    let f = Fixture::new();
    let app = f.repo.join("app");
    let lib = f.repo.join("lib");
    std::fs::create_dir_all(&app).unwrap();
    std::fs::create_dir_all(&lib).unwrap();
    let (app, lib) = (app.to_str().unwrap(), lib.to_str().unwrap());
    f.store.begin_turn("mine", app, "one").unwrap();
    f.write("app/main.txt", "my turn\n");
    f.store.finish_turn("mine", app, "one").unwrap();
    let undo = f.store.rewind("mine", app, "one", false).unwrap();
    f.store.begin_turn("sibling", lib, "s1").unwrap();
    f.write("lib/lib.txt", "staged only\n");
    run_git(&f.repo, &["add", "lib/lib.txt"]).unwrap();
    std::fs::remove_file(f.repo.join("lib/lib.txt")).unwrap();
    f.store.finish_turn("sibling", lib, "s1").unwrap();

    f.store.rewind_undo("mine", app, &undo.undo_id).unwrap();
    assert_eq!(read(&f, "app/main.txt"), "my turn\n");
    assert_eq!(
        run_git(&f.repo, &["show", ":lib/lib.txt"]).unwrap(),
        b"staged only\n"
    );
}

#[test]
fn committed_work_does_not_block_when_the_file_is_edited_again() {
    let f = Fixture::new();
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    turn(&f, "other", "theirs", &[("b.txt", "their file\n")]);
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "their work"]).unwrap();
    turn(&f, "mine", "two", &[("b.txt", "their file\nmine on top\n")]);

    f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    assert_eq!(read(&f, "a.txt"), "original\n");
    assert_eq!(
        run_git(&f.repo, &["show", "HEAD:b.txt"]).unwrap(),
        b"their file\n"
    );
}

#[test]
fn work_another_chat_moved_away_again_does_not_block() {
    let f = Fixture::new();
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    turn(&f, "other", "t1", &[("a.txt", "my turn\ntheir line\n")]);
    assert!(f.store.rewind("mine", f.cwd(), "one", false).is_err());
    // The other chat takes its change elsewhere and puts the file back.
    turn(&f, "other", "t2", &[("a.txt", "my turn\n")]);

    f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    assert_eq!(read(&f, "a.txt"), "original\n");
}

#[test]
fn an_edit_report_does_not_clear_a_file_another_chat_wrote_to_later() {
    // This chat reported writing a.txt. Later two other chats overlapped and
    // one of them changed a.txt with a shell command, which reports nothing.
    let f = Fixture::new();
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    f.write("a.txt", "my turn\n");
    f.store.capture("mine", f.cwd(), &["a.txt".into()]).unwrap();
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();
    f.store.begin_turn("bee", f.cwd(), "b1").unwrap();
    f.store.begin_turn("cee", f.cwd(), "c1").unwrap();
    f.write("a.txt", "my turn\nshell edit by another chat\n");
    f.store.finish_turn("bee", f.cwd(), "b1").unwrap();
    f.store.finish_turn("cee", f.cwd(), "c1").unwrap();

    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    assert_refused_for(&error, "bee,cee");
    assert_eq!(read(&f, "a.txt"), "my turn\nshell edit by another chat\n");
}

#[test]
fn changes_another_chat_made_and_took_back_do_not_block_later() {
    let f = Fixture::new();
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    turn(&f, "other", "t1", &[("a.txt", "my turn\ntheir line\n")]);
    turn(&f, "other", "t2", &[("a.txt", "my turn\n")]);
    turn(&f, "mine", "two", &[("a.txt", "my second turn\n")]);

    f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    assert_eq!(read(&f, "a.txt"), "original\n");
}

#[test]
fn old_turns_without_times_are_judged_one_by_one() {
    // Whichever order the two files are read in, one of these runs reads the
    // later turn first.
    for (first, second) in [("x1", "x2"), ("x2", "x1")] {
        let f = Fixture::new();
        turn(&f, "other", first, &[("a.txt", "their first\n")]);
        turn(&f, "mine", "one", &[("c.txt", "my turn\n")]);
        turn(&f, "other", second, &[("a.txt", "their second\n")]);
        let now = std::time::SystemTime::now();
        for id in [first, second] {
            let path = f
                .dir
                .join("checkpoints/other/turns")
                .join(format!("{id}.json"));
            let mut saved: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            saved["turn"]["startedAt"] = serde_json::Value::Null;
            saved["turn"]["finishedAt"] = serde_json::Value::Null;
            std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(now)
                .unwrap();
        }

        let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
        assert_refused_for(&error, "other");
        assert_eq!(read(&f, "a.txt"), "their second\n");
    }
}

#[test]
fn a_turn_already_running_is_judged_from_where_this_chats_turn_began() {
    // The other chat's turn wrote a second draft before this chat's turn
    // began, then went back to its first draft. Against its own start that
    // looks like no change, yet a rewind would bring the second draft back.
    let f = Fixture::new();
    f.write("b.txt", "their first draft\n");
    f.store.begin_turn("other", f.cwd(), "theirs").unwrap();
    f.write("b.txt", "their second draft\n");
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    f.write("b.txt", "their first draft\n");
    f.store.finish_turn("other", f.cwd(), "theirs").unwrap();
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();

    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    assert_refused_for(&error, "other");
    assert_eq!(read(&f, "b.txt"), "their first draft\n");
    assert_no_undo_points(&f, "mine");
}

#[test]
fn a_continued_turn_is_judged_from_where_the_interrupted_turn_stopped() {
    // A turn continued after a reload keeps the interrupted turn's starting
    // point. Whether the reload came before or after this chat's turn began,
    // the continuation's change back to the first draft must still count.
    for reload_first in [true, false] {
        let f = Fixture::new();
        f.write("b.txt", "their first draft\n");
        f.store.begin_turn("other", f.cwd(), "cut-short").unwrap();
        f.write("b.txt", "their second draft\n");
        if reload_first {
            f.store.begin_turn("other", f.cwd(), "continued").unwrap();
            f.store.begin_turn("mine", f.cwd(), "one").unwrap();
        } else {
            f.store.begin_turn("mine", f.cwd(), "one").unwrap();
            f.store.begin_turn("other", f.cwd(), "continued").unwrap();
        }
        f.write("b.txt", "their first draft\n");
        f.store.finish_turn("other", f.cwd(), "continued").unwrap();
        f.store.finish_turn("mine", f.cwd(), "one").unwrap();

        let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
        assert_refused_for(&error, "other");
        assert_eq!(read(&f, "b.txt"), "their first draft\n");
    }
}

#[test]
fn listing_history_does_not_make_an_old_turn_look_recent() {
    // Turns saved by older versions have no times inside, only the file's own.
    let f = Fixture::new();
    turn(&f, "other", "old", &[("b.txt", "their old work\n")]);
    f.write("b.txt", "replaced since\n");
    let path = f.dir.join("checkpoints/other/turns/old.json");
    let mut saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    saved["turn"]["startedAt"] = serde_json::Value::Null;
    saved["turn"]["finishedAt"] = serde_json::Value::Null;
    std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
    let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(long_ago)
        .unwrap();

    turn(&f, "mine", "one", &[("b.txt", "my turn\n")]);
    // Opening the other chat's history saves its counts into the old file.
    f.store.turns("other").unwrap();

    f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    assert_eq!(read(&f, "b.txt"), "replaced since\n");
}

#[test]
fn a_chat_alone_in_its_folder_rewinds_as_before_however_many_other_chats_exist() {
    let f = Fixture::new();
    // Other chats with history elsewhere must not slow or block this one.
    let elsewhere = f.dir.join("elsewhere");
    std::fs::create_dir_all(&elsewhere).unwrap();
    run_git(&elsewhere, &["init"]).unwrap();
    run_git(&elsewhere, &["config", "user.name", "Test"]).unwrap();
    run_git(
        &elsewhere,
        &["config", "user.email", "test@example.invalid"],
    )
    .unwrap();
    for chat in ["c1", "c2", "c3"] {
        f.store
            .begin_turn(chat, elsewhere.to_str().unwrap(), "t")
            .unwrap();
        std::fs::write(elsewhere.join(format!("{chat}.txt")), "elsewhere\n").unwrap();
        f.store
            .finish_turn(chat, elsewhere.to_str().unwrap(), "t")
            .unwrap();
    }
    turn(&f, "mine", "one", &[("a.txt", "my turn\n")]);
    let started = std::time::Instant::now();
    f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    assert_eq!(read(&f, "a.txt"), "original\n");
    assert!(elsewhere.join("c1.txt").exists());
    // Generous: the budget for a refusal is 300 ms; this only catches a scan
    // that reads every chat's whole history.
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
}
