//! Undoing a rewind after the chat has moved on: the last few rewinds stay
//! undoable, and a late Undo never takes away work done since the rewind.
use super::*;

fn read(f: &Fixture, path: &str) -> String {
    std::fs::read_to_string(f.repo.join(path)).unwrap()
}

fn turn(f: &Fixture, id: &str, files: &[(&str, &str)]) {
    f.store.begin_turn("mine", f.cwd(), id).unwrap();
    for (path, text) in files {
        f.write(path, text);
    }
    f.store.finish_turn("mine", f.cwd(), id).unwrap();
}

fn undo_files(f: &Fixture) -> usize {
    let dir = f.dir.join("checkpoints/mine/rewinds");
    std::fs::read_dir(&dir).map_or(0, |entries| entries.count())
}

fn undo_refs(f: &Fixture) -> usize {
    let refs = run_git(
        &f.repo,
        &[
            "for-each-ref",
            "--format=%(refname)",
            "refs/monocode/rewinds/mine/",
        ],
    )
    .unwrap();
    String::from_utf8_lossy(&refs).lines().count()
}

#[test]
fn a_rewind_stays_listed_after_later_turns() {
    let f = Fixture::new();
    turn(&f, "one", &[("a.txt", "edited\n")]);
    let rewind = f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    turn(&f, "two", &[("c.txt", "new\n")]);

    let listed = f.store.rewind_list("mine", f.cwd()).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].undo_id, rewind.undo_id);
    assert_eq!(listed[0].turn_id, "one");
    assert_eq!(listed[0].files, 1);
    assert!(listed[0].created_at > 0);
}

#[test]
fn a_later_undo_puts_back_only_what_the_rewind_changed() {
    let f = Fixture::new();
    turn(&f, "one", &[("a.txt", "edited\n")]);
    let rewind = f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    assert_eq!(read(&f, "a.txt"), "original\n");
    // Work done after the rewind, in files the rewind never touched.
    turn(&f, "two", &[("c.txt", "new\n")]);
    std::fs::remove_file(f.repo.join("delete.txt")).unwrap();

    let undone = f
        .store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .unwrap();
    assert_eq!(undone.files, vec!["a.txt".to_string()]);
    assert_eq!(read(&f, "a.txt"), "edited\n");
    assert_eq!(read(&f, "c.txt"), "new\n");
    assert!(!f.repo.join("delete.txt").exists());
}

#[test]
fn a_later_undo_refuses_when_a_file_it_would_put_back_changed_since() {
    let f = Fixture::new();
    turn(&f, "one", &[("a.txt", "edited\n"), ("b.txt", "added\n")]);
    let rewind = f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    turn(&f, "two", &[("a.txt", "newer\n")]);
    let (files, refs) = (undo_files(&f), undo_refs(&f));

    let error = f
        .store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .unwrap_err();
    assert!(error.starts_with("Cannot undo"), "{error}");
    assert!(error.contains("(a.txt)"), "{error}");
    // Nothing moved, not even the file that could have gone back, and the
    // refusal left no backup behind.
    assert_eq!(read(&f, "a.txt"), "newer\n");
    assert!(!f.repo.join("b.txt").exists());
    assert_eq!((undo_files(&f), undo_refs(&f)), (files, refs));
    // The rewind is still there to undo once the file is as the rewind left it.
    assert_eq!(f.store.rewind_list("mine", f.cwd()).unwrap().len(), 1);
    f.write("a.txt", "original\n");
    f.store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .unwrap();
    assert_eq!(read(&f, "a.txt"), "edited\n");
    assert_eq!(read(&f, "b.txt"), "added\n");
}

#[test]
fn a_file_the_rewind_removed_blocks_undo_once_it_is_written_again() {
    let f = Fixture::new();
    turn(&f, "one", &[("b.txt", "added\n")]);
    let rewind = f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    assert!(!f.repo.join("b.txt").exists());
    turn(&f, "two", &[("b.txt", "a different file\n")]);

    let error = f
        .store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .unwrap_err();
    assert!(error.contains("(b.txt)"), "{error}");
    assert_eq!(read(&f, "b.txt"), "a different file\n");
}

#[test]
fn a_later_undo_goes_ahead_once_the_newer_work_is_committed() {
    let f = Fixture::new();
    turn(&f, "one", &[("a.txt", "edited\n"), ("b.txt", "added\n")]);
    let rewind = f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    turn(&f, "two", &[("a.txt", "newer\n"), ("b.txt", "newer too\n")]);
    assert!(f
        .store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .is_err());

    // Committed work is safe in Git, so Undo may write over it.
    run_git(&f.repo, &["add", "a.txt", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "newer work"]).unwrap();
    let head = run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap();
    f.store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .unwrap();
    assert_eq!(read(&f, "a.txt"), "edited\n");
    assert_eq!(read(&f, "b.txt"), "added\n");
    assert_eq!(run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap(), head);
    let show = run_git(&f.repo, &["show", "HEAD:a.txt"]).unwrap();
    assert_eq!(show, b"newer\n");
}

#[test]
fn an_undone_rewind_leaves_the_list() {
    let f = Fixture::new();
    turn(&f, "one", &[("a.txt", "edited\n")]);
    let rewind = f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    assert_eq!(f.store.rewind_list("mine", f.cwd()).unwrap().len(), 1);
    f.store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .unwrap();
    // Neither the rewind nor the backup its Undo made is offered again.
    assert_eq!(f.store.rewind_list("mine", f.cwd()).unwrap(), Vec::new());
    assert!(f
        .store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .is_err());
    assert_eq!(read(&f, "a.txt"), "edited\n");
}

#[test]
fn only_the_last_five_rewinds_are_kept() {
    let f = Fixture::new();
    let mut made = Vec::new();
    for round in 0..7 {
        let id = format!("turn-{round}");
        turn(&f, &id, &[("a.txt", &format!("round {round}\n"))]);
        made.push(f.store.rewind("mine", f.cwd(), &id, false).unwrap().undo_id);
        // Listed newest first: file times are too coarse to order these.
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    let listed = f.store.rewind_list("mine", f.cwd()).unwrap();
    let kept: Vec<_> = listed.iter().map(|entry| entry.undo_id.clone()).collect();
    let newest: Vec<_> = made.iter().rev().take(5).cloned().collect();
    assert_eq!(kept, newest);
    assert_eq!(listed[0].turn_id, "turn-6");
    // The two oldest are gone from disk, with both Git refs of each.
    assert_eq!(undo_files(&f), 5);
    assert_eq!(undo_refs(&f), 10);
    assert!(f.store.rewind_undo("mine", f.cwd(), &made[0]).is_err());
}

#[test]
fn another_folders_rewinds_are_not_listed() {
    let f = Fixture::new();
    turn(&f, "one", &[("a.txt", "edited\n")]);
    f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    let elsewhere = f.dir.join("elsewhere");
    std::fs::create_dir_all(&elsewhere).unwrap();
    run_git(&elsewhere, &["init"]).unwrap();
    assert_eq!(
        f.store
            .rewind_list("mine", elsewhere.to_str().unwrap())
            .unwrap(),
        Vec::new()
    );
    assert_eq!(f.store.rewind_list("other", f.cwd()).unwrap(), Vec::new());
}

#[test]
fn a_later_undo_leaves_the_branch_alone_when_it_has_moved_since() {
    let f = Fixture::new();
    run_git(&f.repo, &["checkout", "-b", "mc/test"]).unwrap();
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    f.write("a.txt", "committed\n");
    run_git(&f.repo, &["commit", "-am", "turn"]).unwrap();
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();
    let rewind = f.store.rewind("mine", f.cwd(), "one", true).unwrap();
    assert!(rewind.head_moved);

    // A commit made after the rewind. Putting the branch back where it was
    // before the rewind would drop it.
    f.write("c.txt", "later work\n");
    run_git(&f.repo, &["add", "c.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "later"]).unwrap();
    let head = run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap();

    let undone = f
        .store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .unwrap();
    assert!(!undone.head_moved);
    assert_eq!(run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(read(&f, "a.txt"), "committed\n");
    assert_eq!(read(&f, "c.txt"), "later work\n");
    // The later commit's file is still staged as committed: not shown as new.
    let status = run_git(&f.repo, &["status", "--porcelain", "--", "c.txt"]).unwrap();
    assert!(status.is_empty(), "{}", String::from_utf8_lossy(&status));
}

#[test]
fn an_undo_straight_after_the_rewind_still_moves_the_branch_back() {
    let f = Fixture::new();
    run_git(&f.repo, &["checkout", "-b", "mc/test"]).unwrap();
    let start = run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap();
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    f.write("a.txt", "committed\n");
    run_git(&f.repo, &["commit", "-am", "turn"]).unwrap();
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();
    let committed = run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap();
    let rewind = f.store.rewind("mine", f.cwd(), "one", true).unwrap();
    assert_eq!(run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap(), start);

    let undone = f
        .store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .unwrap();
    assert!(undone.head_moved);
    assert_eq!(run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap(), committed);
    assert_eq!(read(&f, "a.txt"), "committed\n");
}

/// When a rewind fails halfway and putting things back fails too, the error
/// names a recovery point. That point has to work on the half-restored folder.
#[cfg(unix)]
#[test]
fn the_recovery_point_of_a_half_failed_rewind_can_be_undone() {
    use std::os::unix::fs::PermissionsExt;
    struct Unlock(PathBuf);
    impl Drop for Unlock {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
            crate::checkpoint::rewind::FAIL_ROLLBACK.with(|fail| fail.set(false));
        }
    }

    let f = Fixture::new();
    f.write("locked/b.txt", "original\n");
    run_git(&f.repo, &["add", "."]).unwrap();
    run_git(&f.repo, &["commit", "-m", "locked"]).unwrap();
    turn(
        &f,
        "one",
        &[("deep/er/a.txt", "edited\n"), ("locked/b.txt", "edited\n")],
    );
    let locked = Unlock(f.repo.join("locked"));
    std::fs::set_permissions(&locked.0, std::fs::Permissions::from_mode(0o555)).unwrap();
    // Root can bypass mode bits; this test needs enforced permissions.
    let probe = locked.0.join("probe");
    if std::fs::write(&probe, "probe").is_ok() {
        std::fs::remove_file(probe).unwrap();
        return;
    }
    crate::checkpoint::rewind::FAIL_ROLLBACK.with(|fail| fail.set(true));
    let error = f.store.rewind("mine", f.cwd(), "one", false).unwrap_err();
    crate::checkpoint::rewind::FAIL_ROLLBACK.with(|fail| fail.set(false));
    std::fs::set_permissions(&locked.0, std::fs::Permissions::from_mode(0o755)).unwrap();
    // The deeper file went first, so the folder is now half rewound.
    assert!(!f.repo.join("deep/er/a.txt").exists(), "{error}");
    assert_eq!(read(&f, "locked/b.txt"), "edited\n");
    let id = error
        .split("saved as undo point ")
        .nth(1)
        .unwrap_or_else(|| panic!("{error}"))
        .trim_end_matches('.');

    f.store.rewind_undo("mine", f.cwd(), id).unwrap();
    assert_eq!(read(&f, "deep/er/a.txt"), "edited\n");
    assert_eq!(read(&f, "locked/b.txt"), "edited\n");
    // A failed rewind is not offered as a rewind to undo.
    assert!(f.store.rewind_list("mine", f.cwd()).unwrap().is_empty());
}

/// A point leaves the list for good even when its Git refs cannot be removed:
/// a listed point must never be one whose snapshot Git may have dropped.
#[test]
fn a_pruned_rewind_is_forgotten_even_if_its_refs_cannot_be_removed() {
    let f = Fixture::new();
    let mut made = Vec::new();
    for round in 0..6 {
        let id = format!("turn-{round}");
        turn(&f, &id, &[("a.txt", &format!("round {round}\n"))]);
        made.push(f.store.rewind("mine", f.cwd(), &id, false).unwrap().undo_id);
        if round == 0 {
            let path = f
                .dir
                .join(format!("checkpoints/mine/rewinds/{}.json", made[0]));
            let mut point: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            assert!(point["repo"].is_string());
            point["repo"] = f.dir.join("gone").to_str().unwrap().into();
            std::fs::write(&path, serde_json::to_vec(&point).unwrap()).unwrap();
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    assert_eq!(undo_files(&f), 5);
    assert!(!f
        .dir
        .join(format!("checkpoints/mine/rewinds/{}.json", made[0]))
        .exists());
}
