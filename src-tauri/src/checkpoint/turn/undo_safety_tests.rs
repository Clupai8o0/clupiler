use super::*;
use std::fs;

fn rewind_edit(f: &Fixture, turn: &str) -> String {
    f.store.begin_turn("mine", f.cwd(), turn).unwrap();
    f.write("a.txt", turn);
    f.store.finish_turn("mine", f.cwd(), turn).unwrap();
    f.store
        .rewind("mine", f.cwd(), turn, false)
        .unwrap()
        .undo_id
}

fn points(f: &Fixture) -> PathBuf {
    f.dir.join("checkpoints/mine/rewinds")
}

#[cfg(unix)]
#[test]
fn an_executable_bit_change_alone_blocks_undo() {
    let f = Fixture::new();
    let id = rewind_edit(&f, "first");
    set_file_mode(&f.repo.join("a.txt"), Some(0o755)).unwrap();
    let error = f.store.rewind_undo("mine", f.cwd(), &id).unwrap_err();
    assert!(error.contains("(a.txt)"), "{error}");
    assert_eq!(file_mode(&f.repo.join("a.txt")), Some(0o755));
}

#[test]
fn a_deletion_blocks_undo_until_committed() {
    let f = Fixture::new();
    let id = rewind_edit(&f, "first");
    run_git(&f.repo, &["rm", "a.txt"]).unwrap();
    let error = f.store.rewind_undo("mine", f.cwd(), &id).unwrap_err();
    assert!(error.contains("(a.txt)"), "{error}");
    assert!(!f.repo.join("a.txt").exists());
    run_git(&f.repo, &["commit", "-m", "delete"]).unwrap();
    let undone = f.store.rewind_undo("mine", f.cwd(), &id).unwrap();
    assert_eq!(undone.files, ["a.txt"]);
    assert_eq!(fs::read(f.repo.join("a.txt")).unwrap(), b"first");
    assert!(run_git(&f.repo, &["show", ":a.txt"]).is_err());
}

#[test]
fn refusal_names_the_first_three_paths_in_order_and_counts_the_rest() {
    let f = Fixture::new();
    let paths = ["z", "a.txt", "e", "d", "b"];
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    for path in paths {
        f.write(path, "turn");
    }
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();
    let id = f
        .store
        .rewind("mine", f.cwd(), "one", false)
        .unwrap()
        .undo_id;
    for path in paths {
        f.write(path, "later");
    }
    let error = f.store.rewind_undo("mine", f.cwd(), &id).unwrap_err();
    assert_eq!(error, "Cannot undo this rewind: files changed since it (a.txt, b, d and 2 more). Commit them first, then undo again.");
}

#[test]
fn old_point_still_restores_the_entire_folder() {
    let f = Fixture::new();
    let id = rewind_edit(&f, "first");
    let path = points(&f).join(format!("{id}.json"));
    let mut point: serde_json::Value = read_json(&path).unwrap();
    point.as_object_mut().unwrap().retain(|key, _| {
        matches!(
            key.as_str(),
            "cwd"
                | "repo"
                | "head"
                | "snapshot"
                | "createdAt"
                | "headMoved"
                | "branch"
                | "indexTree"
        )
    });
    write_json(&path, &point).unwrap();
    assert!(f.store.rewind_list("mine", f.cwd()).unwrap().is_empty());
    f.write("later", "outside original change");
    f.write("a.txt", "changed again");
    let undone = f.store.rewind_undo("mine", f.cwd(), &id).unwrap();
    assert_eq!(undone.files, ["a.txt", "later"]);
    assert_eq!(fs::read(f.repo.join("a.txt")).unwrap(), b"first");
    assert!(!f.repo.join("later").exists());
}

#[test]
fn only_the_five_newest_undo_backups_and_their_refs_remain() {
    let f = Fixture::new();
    let mut backups = Vec::new();
    for i in 0..6 {
        let id = rewind_edit(&f, &format!("turn{i}"));
        backups.push(f.store.rewind_undo("mine", f.cwd(), &id).unwrap().undo_id);
        assert!(f.store.rewind_list("mine", f.cwd()).unwrap().is_empty());
    }
    let refs = run_git(
        &f.repo,
        &[
            "for-each-ref",
            "--format=%(refname)",
            "refs/monocode/rewinds/mine/",
        ],
    )
    .unwrap();
    let refs = String::from_utf8(refs).unwrap();
    assert_eq!(refs.lines().count(), 10);
    assert_eq!(fs::read_dir(points(&f)).unwrap().count(), 5);
    for id in &backups[1..] {
        assert!(points(&f).join(format!("{id}.json")).exists());
        for suffix in ["", "-index"] {
            assert!(refs
                .lines()
                .any(|line| line == format!("refs/monocode/rewinds/mine/{id}{suffix}")));
        }
    }
    assert!(f.store.rewind_undo("mine", f.cwd(), &backups[0]).is_err());
}

#[test]
fn listing_skips_broken_points_and_needs_no_repository() {
    let f = Fixture::new();
    let id = rewind_edit(&f, "first");
    fs::write(points(&f).join("damaged.json"), b"{").unwrap();
    fs::rename(f.repo.join(".git"), f.dir.join("metadata")).unwrap();
    let listed = f
        .store
        .rewind_list("mine", &format!("{}/.", f.cwd()))
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].undo_id, id);
    f.write("a.txt", "uncommitted");
    let error = f.store.rewind_undo("mine", f.cwd(), &id).unwrap_err();
    assert!(error.contains("(a.txt)"), "{error}");
}

#[test]
fn head_and_staging_are_restored_together_only_if_both_are_unchanged() {
    for stage_later in [false, true] {
        let f = Fixture::new();
        run_git(&f.repo, &["checkout", "-b", "mc/test"]).unwrap();
        f.store.begin_turn("mine", f.cwd(), "one").unwrap();
        f.write("a.txt", "committed");
        run_git(&f.repo, &["commit", "-am", "turn"]).unwrap();
        f.write("a.txt", "staged");
        run_git(&f.repo, &["add", "a.txt"]).unwrap();
        f.write("a.txt", "unstaged");
        f.store.finish_turn("mine", f.cwd(), "one").unwrap();
        let before = run_git(&f.repo, &["write-tree"]).unwrap();
        let rewind = f.store.rewind("mine", f.cwd(), "one", true).unwrap();
        assert!(rewind.head_moved);
        let head = run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap();
        if stage_later {
            f.write("later", "staged only");
            run_git(&f.repo, &["add", "later"]).unwrap();
            fs::remove_file(f.repo.join("later")).unwrap();
        }
        let later = run_git(&f.repo, &["write-tree"]).unwrap();
        let result = f
            .store
            .rewind_undo("mine", f.cwd(), &rewind.undo_id)
            .unwrap();
        assert_eq!(result.head_moved, !stage_later);
        assert_eq!(fs::read(f.repo.join("a.txt")).unwrap(), b"unstaged");
        assert_eq!(
            run_git(&f.repo, &["write-tree"]).unwrap(),
            if stage_later { later } else { before }
        );
        if stage_later {
            assert_eq!(run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap(), head);
        }
    }
}

#[test]
fn unrelated_shared_turn_is_left_intact() {
    let f = Fixture::new();
    let id = rewind_edit(&f, "first");
    f.store.begin_turn("other", f.cwd(), "two").unwrap();
    f.write("other", "their work");
    f.store.finish_turn("other", f.cwd(), "two").unwrap();
    let undo = f.store.rewind_undo("mine", f.cwd(), &id).unwrap();
    assert_eq!(undo.files, ["a.txt"]);
    assert_eq!(fs::read(f.repo.join("other")).unwrap(), b"their work");
}

#[test]
fn undo_cannot_replace_a_directory_of_newer_files() {
    let f = Fixture::new();
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    f.write("new", "file");
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();
    let rewind = f.store.rewind("mine", f.cwd(), "one", false).unwrap();
    f.write("new/other.txt", "unrelated");
    assert!(f
        .store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .is_err());
    assert_eq!(
        fs::read(f.repo.join("new/other.txt")).unwrap(),
        b"unrelated"
    );
    assert_eq!(fs::read_dir(points(&f)).unwrap().count(), 1);
}

#[test]
fn later_intent_to_add_also_keeps_the_branch_in_place() {
    let f = Fixture::new();
    run_git(&f.repo, &["checkout", "-b", "mc/intent"]).unwrap();
    f.store.begin_turn("mine", f.cwd(), "one").unwrap();
    f.write("a.txt", "committed");
    run_git(&f.repo, &["commit", "-am", "turn"]).unwrap();
    f.store.finish_turn("mine", f.cwd(), "one").unwrap();
    let rewind = f.store.rewind("mine", f.cwd(), "one", true).unwrap();
    f.write("intent", "later");
    run_git(&f.repo, &["add", "-N", "intent"]).unwrap();
    let entries = run_git(&f.repo, &["ls-files", "--stage"]).unwrap();
    let undo = f
        .store
        .rewind_undo("mine", f.cwd(), &rewind.undo_id)
        .unwrap();
    assert!(!undo.head_moved);
    assert_eq!(run_git(&f.repo, &["ls-files", "--stage"]).unwrap(), entries);
}

#[test]
fn refusal_avoids_capturing_unrelated_files() {
    let f = Fixture::new();
    let id = rewind_edit(&f, "first");
    for i in 0..3000 {
        f.write(&format!("other/file{i}"), "unrelated");
    }
    // A full workspace capture would invoke this required but missing filter.
    f.write(".gitattributes", "other/** filter=unavailable\n");
    run_git(&f.repo, &["config", "filter.unavailable.required", "true"]).unwrap();
    f.write("a.txt", "newer");
    let start = std::time::Instant::now();
    let error = f.store.rewind_undo("mine", f.cwd(), &id).unwrap_err();
    eprintln!(
        "Undo refusal with 3000 unrelated files took {:?}",
        start.elapsed()
    );
    assert!(error.contains("(a.txt)"), "{error}");
    assert_eq!(fs::read_dir(points(&f)).unwrap().count(), 1);
}

#[test]
fn undo_removes_an_unchanged_restored_file_even_if_later_ignored() {
    let f = Fixture::new();
    f.write("sub/temp.txt", "untracked original");
    let sub = f.repo.join("sub");
    let cwd = sub.to_str().unwrap();
    f.store.begin_turn("mine", cwd, "one").unwrap();
    fs::remove_file(sub.join("temp.txt")).unwrap();
    f.store.finish_turn("mine", cwd, "one").unwrap();
    let rewind = f.store.rewind("mine", cwd, "one", false).unwrap();
    f.write("sub/.gitignore", "temp.txt\n");
    let undo = f.store.rewind_undo("mine", cwd, &rewind.undo_id).unwrap();
    assert_eq!(undo.files, ["temp.txt"]);
    assert!(!sub.join("temp.txt").exists());
    assert_eq!(fs::read(sub.join(".gitignore")).unwrap(), b"temp.txt\n");
}

#[test]
fn committed_paths_already_at_the_target_are_omitted_from_the_result() {
    let f = Fixture::new();
    let id = rewind_edit(&f, "first");
    f.write("a.txt", "first");
    run_git(&f.repo, &["commit", "-am", "already restored"]).unwrap();
    let result = f.store.rewind_undo("mine", f.cwd(), &id).unwrap();
    assert!(result.files.is_empty());
    assert!(f.store.rewind_list("mine", f.cwd()).unwrap().is_empty());
}
