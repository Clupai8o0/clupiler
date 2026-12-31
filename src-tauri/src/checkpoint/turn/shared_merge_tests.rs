use super::*;

#[test]
fn a_staged_addition_still_counts_after_the_path_becomes_ignored() {
    let f = Fixture::new();
    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    f.write("b.txt", "their draft\n");
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    f.store.finish_turn("other", f.cwd(), "one").unwrap();

    // The real add -A will keep this staged file even though a fresh index
    // starting at HEAD would now ignore it.
    f.write(".git/info/exclude", "b.txt\n");
    let index = std::fs::read(f.repo.join(".git/index")).unwrap();
    let reason = f
        .store
        .check_shared_merge("mine", &f.repo)
        .unwrap()
        .unwrap();
    assert!(reason.contains("(b.txt)"), "{reason}");
    assert_eq!(std::fs::read(f.repo.join(".git/index")).unwrap(), index);
}

#[cfg(unix)]
#[test]
fn a_commit_of_just_the_contents_does_not_settle_the_executable_bit() {
    use std::os::unix::fs::PermissionsExt;

    let f = Fixture::new();
    run_git(&f.repo, &["config", "core.filemode", "true"]).unwrap();
    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    f.write("run.sh", "#!/bin/sh\n");
    let script = f.repo.join("run.sh");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    f.store.finish_turn("other", f.cwd(), "one").unwrap();
    run_git(&f.repo, &["add", "--chmod=-x", "run.sh"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "contents only"]).unwrap();
    let reason = f
        .store
        .check_shared_merge("mine", &f.repo)
        .unwrap()
        .unwrap();
    assert!(reason.contains("(run.sh)"), "{reason}");

    // Commit times are whole seconds: only a later second is surely later.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    run_git(&f.repo, &["commit", "-am", "make executable"]).unwrap();
    f.write("run.sh", "#!/bin/sh\necho next\n");
    run_git(&f.repo, &["commit", "-am", "next version"]).unwrap();
    f.write("run.sh", "#!/bin/sh\necho latest\n");
    assert_eq!(f.store.check_shared_merge("mine", &f.repo).unwrap(), None);
}

#[test]
fn an_earlier_commit_does_not_settle_the_same_contents_written_again_later() {
    let f = Fixture::new();
    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    f.write("b.txt", "theirs\n");
    f.store.finish_turn("other", f.cwd(), "one").unwrap();
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "their work"]).unwrap();
    f.write("b.txt", "replaced\n");
    run_git(&f.repo, &["commit", "-am", "replaced"]).unwrap();

    // The other chat puts its version back and leaves it unsaved. The commit
    // from before this turn says nothing about it.
    f.store.begin_turn("other", f.cwd(), "two").unwrap();
    f.write("b.txt", "theirs\n");
    f.store.finish_turn("other", f.cwd(), "two").unwrap();
    let reason = f
        .store
        .check_shared_merge("mine", &f.repo)
        .unwrap()
        .unwrap();
    assert!(reason.contains("(b.txt)"), "{reason}");

    // Committing it now does settle it, whatever is written afterwards.
    // Commit times are whole seconds: only a later second is surely later.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    run_git(&f.repo, &["commit", "-am", "theirs again"]).unwrap();
    f.write("b.txt", "replaced once more\n");
    run_git(&f.repo, &["commit", "-am", "replaced once more"]).unwrap();
    f.write("b.txt", "mine\n");
    assert_eq!(f.store.check_shared_merge("mine", &f.repo).unwrap(), None);
}

#[test]
fn a_turn_whose_starting_commit_is_gone_blocks_instead_of_failing() {
    let f = Fixture::new();
    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    f.write("b.txt", "their draft\n");
    f.store.finish_turn("other", f.cwd(), "one").unwrap();

    // A rebase and a cleanup can remove the commit the turn started on.
    let path = f.dir.join("checkpoints/other/turns/one.json");
    let mut saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    saved["turn"]["head"] = "1234567890123456789012345678901234567890".into();
    std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();

    let reason = f
        .store
        .check_shared_merge("mine", &f.repo)
        .unwrap()
        .unwrap();
    assert!(reason.contains("(b.txt)"), "{reason}");
}

#[test]
fn commits_made_before_the_turn_do_not_settle_it_when_they_arrive_later() {
    let f = Fixture::new();
    // Another branch once held the same contents and dropped them again.
    run_git(&f.repo, &["checkout", "-b", "up"]).unwrap();
    f.write("b.txt", "theirs\n");
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "add"]).unwrap();
    run_git(&f.repo, &["rm", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "drop"]).unwrap();
    run_git(&f.repo, &["checkout", "-"]).unwrap();
    // Commit times are whole seconds.
    std::thread::sleep(std::time::Duration::from_millis(1100));

    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    f.write("b.txt", "theirs\n");
    f.store.finish_turn("other", f.cwd(), "one").unwrap();
    // Bringing that branch in adds its commits after the turn's start.
    run_git(&f.repo, &["merge", "up"]).unwrap();

    let reason = f
        .store
        .check_shared_merge("mine", &f.repo)
        .unwrap()
        .unwrap();
    assert!(reason.contains("(b.txt)"), "{reason}");
}

#[test]
fn rewritten_history_does_not_settle_work_written_before_the_rewrite() {
    let f = Fixture::new();
    f.write("b.txt", "theirs\n");
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "add"]).unwrap();
    f.write("b.txt", "replaced\n");
    run_git(&f.repo, &["commit", "-am", "replace"]).unwrap();

    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    f.write("b.txt", "theirs\n");
    f.store.finish_turn("other", f.cwd(), "one").unwrap();

    // A rebase makes new copies of both commits, dated now.
    let text = |args: &[&str]| {
        String::from_utf8(run_git(&f.repo, args).unwrap())
            .unwrap()
            .trim()
            .to_string()
    };
    let add = text(&["commit-tree", "HEAD~1^{tree}", "-p", "HEAD~2", "-m", "add"]);
    let replace = text(&["commit-tree", "HEAD^{tree}", "-p", &add, "-m", "replace"]);
    run_git(&f.repo, &["update-ref", "HEAD", &replace]).unwrap();

    let reason = f
        .store
        .check_shared_merge("mine", &f.repo)
        .unwrap()
        .unwrap();
    assert!(reason.contains("(b.txt)"), "{reason}");
}

#[test]
fn a_commit_in_the_second_the_turn_began_does_not_settle_it() {
    let f = Fixture::new();
    run_git(&f.repo, &["checkout", "-b", "up"]).unwrap();
    f.write("b.txt", "theirs\n");
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "add"]).unwrap();
    let added = String::from_utf8(run_git(&f.repo, &["log", "-1", "--format=%ct"]).unwrap())
        .unwrap()
        .trim()
        .parse::<u64>()
        .unwrap();
    run_git(&f.repo, &["rm", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "drop"]).unwrap();
    run_git(&f.repo, &["checkout", "-"]).unwrap();

    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    f.write("b.txt", "theirs\n");
    f.store.finish_turn("other", f.cwd(), "one").unwrap();
    // Commit times are whole seconds, so a turn that began later in that
    // second cannot tell the commit came first.
    let path = f.dir.join("checkpoints/other/turns/one.json");
    let mut saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    saved["turn"]["startedAt"] = (added * 1000 + 999).into();
    std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
    run_git(&f.repo, &["merge", "up"]).unwrap();

    let reason = f
        .store
        .check_shared_merge("mine", &f.repo)
        .unwrap()
        .unwrap();
    assert!(reason.contains("(b.txt)"), "{reason}");
}

#[cfg(unix)]
#[test]
fn a_commit_of_just_the_executable_bit_settles_it() {
    use std::os::unix::fs::PermissionsExt;

    let f = Fixture::new();
    run_git(&f.repo, &["config", "core.filemode", "true"]).unwrap();
    f.write("run.sh", "#!/bin/sh\n");
    run_git(&f.repo, &["add", "run.sh"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "add script"]).unwrap();

    // The other chat only makes the script executable: same contents.
    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    let script = f.repo.join("run.sh");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    f.store.finish_turn("other", f.cwd(), "one").unwrap();
    let reason = f
        .store
        .check_shared_merge("mine", &f.repo)
        .unwrap()
        .unwrap();
    assert!(reason.contains("(run.sh)"), "{reason}");

    // Commit times are whole seconds: only a later second is surely later.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    run_git(&f.repo, &["commit", "-am", "make executable"]).unwrap();
    f.write("run.sh", "#!/bin/sh\necho next\n");
    run_git(&f.repo, &["commit", "-am", "next version"]).unwrap();
    f.write("run.sh", "#!/bin/sh\necho latest\n");
    assert_eq!(f.store.check_shared_merge("mine", &f.repo).unwrap(), None);
}

#[test]
fn a_committed_deletion_settles_it() {
    let f = Fixture::new();
    f.write("b.txt", "old\n");
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "add"]).unwrap();

    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    std::fs::remove_file(f.repo.join("b.txt")).unwrap();
    f.store.finish_turn("other", f.cwd(), "one").unwrap();
    let reason = f
        .store
        .check_shared_merge("mine", &f.repo)
        .unwrap()
        .unwrap();
    assert!(reason.contains("(b.txt)"), "{reason}");

    // Commit times are whole seconds: only a later second is surely later.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    run_git(&f.repo, &["commit", "-am", "remove"]).unwrap();
    f.write("b.txt", "replacement\n");
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "replacement"]).unwrap();
    f.write("b.txt", "mine\n");
    assert_eq!(f.store.check_shared_merge("mine", &f.repo).unwrap(), None);
}

#[test]
fn a_deletion_committed_before_the_turn_does_not_settle_a_later_one() {
    let f = Fixture::new();
    run_git(&f.repo, &["checkout", "-b", "up"]).unwrap();
    f.write("b.txt", "old\n");
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "add"]).unwrap();
    run_git(&f.repo, &["rm", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "drop"]).unwrap();
    run_git(&f.repo, &["checkout", "-"]).unwrap();
    f.write("b.txt", "kept here\n");
    run_git(&f.repo, &["add", "b.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "kept here"]).unwrap();

    // The other chat deletes the file and leaves that unsaved. An older
    // deletion that arrives by a merge says nothing about it.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    std::fs::remove_file(f.repo.join("b.txt")).unwrap();
    f.store.finish_turn("other", f.cwd(), "one").unwrap();
    run_git(&f.repo, &["checkout", "--", "b.txt"]).unwrap();
    run_git(&f.repo, &["merge", "-s", "ours", "up"]).unwrap();
    std::fs::remove_file(f.repo.join("b.txt")).unwrap();

    let reason = f
        .store
        .check_shared_merge("mine", &f.repo)
        .unwrap()
        .unwrap();
    assert!(reason.contains("(b.txt)"), "{reason}");
}
