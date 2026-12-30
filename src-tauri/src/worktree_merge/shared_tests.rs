//! Merge in a chat worktree two chats share: merging stages every change in
//! the folder, so it must not take work another chat has not committed yet.
use super::*;
use crate::checkpoint::CheckpointStore;

struct Shared {
    repo: TempRepo,
    wt: PathBuf,
    store: CheckpointStore,
}

impl Shared {
    fn new() -> Self {
        let repo = TempRepo::new();
        let wt = repo.add_worktree("mc/shared", "main");
        let store = CheckpointStore::for_tests(repo.dir.join("checkpoints"));
        Self { repo, wt, store }
    }

    /// One finished turn of `session` in the shared folder.
    fn turn(&self, session: &str, id: &str, files: &[(&str, &str)]) {
        self.store.begin_test_turn(session, &self.wt, id);
        for (path, text) in files {
            std::fs::write(self.wt.join(path), text).unwrap();
        }
        self.store.finish_test_turn(session, &self.wt, id);
    }

    fn commit_all(&self, message: &str) {
        git_checked(&self.wt, &["add", "-A"]).unwrap();
        git_checked(
            &self.wt,
            &[
                "-c",
                "user.name=Test User",
                "-c",
                "user.email=test@example.com",
                "commit",
                "-m",
                message,
            ],
        )
        .unwrap();
    }

    fn merge_as(&self, session: &str) -> MergeResult {
        merge_back_core(
            &self.repo.root,
            &self.wt,
            "main",
            "merge",
            &[],
            &|| false,
            &|root| self.store.check_shared_merge(session, root),
            false,
        )
        .unwrap()
    }

    fn on_main(&self, path: &str) -> bool {
        self.repo.root.join(path).exists()
    }

    fn read(&self, path: &str) -> String {
        std::fs::read_to_string(self.wt.join(path)).unwrap()
    }

    /// Everything Git knows about the shared folder that a refused merge must
    /// leave alone: the branch tip, what is staged, what is changed, and refs.
    fn state(&self) -> String {
        [
            git_out(&self.wt, &["rev-parse", "HEAD"]),
            git_out(&self.wt, &["diff", "--cached", "--name-only"]),
            git_out(&self.wt, &["status", "--porcelain"]),
            git_out(
                &self.wt,
                &["for-each-ref", "--format=%(refname) %(objectname)"],
            ),
        ]
        .join("--\n")
    }
}

fn assert_refused_for(result: &MergeResult, chats: &str, file: &str) {
    assert_eq!(result.status, MergeOutcome::Blocked);
    assert!(!result.removed);
    let reason = result.reason.as_deref().unwrap();
    assert!(reason.starts_with("Cannot merge: "), "{reason}");
    assert!(reason.contains("another chat"), "{reason}");
    assert!(reason.contains(file), "{reason}");
    assert!(reason.ends_with(&format!("[chats:{chats}]")), "{reason}");
}

#[test]
fn merge_refuses_while_another_chat_has_uncommitted_work_in_the_folder() {
    let s = Shared::new();
    s.turn("mine", "one", &[("a.txt", "my work\n")]);
    s.turn("other", "theirs", &[("b.txt", "half finished\n")]);
    let before = s.state();

    let result = s.merge_as("mine");
    assert_refused_for(&result, "other", "(b.txt)");
    assert_eq!(
        result.reason.as_deref().unwrap(),
        "Cannot merge: files in this folder changed while another chat was working here (b.txt). Commit or move those changes first. [chats:other]"
    );
    // Nothing was staged, committed, merged or removed.
    assert_eq!(s.state(), before);
    assert_eq!(s.read("b.txt"), "half finished\n");
    assert!(!s.on_main("a.txt") && !s.on_main("b.txt"));
    assert!(branch_exists(&s.repo.root, "mc/shared"));
}

#[test]
fn merge_names_every_blocking_chat_once_in_a_stable_order() {
    let s = Shared::new();
    s.turn("mine", "one", &[("a.txt", "my work\n")]);
    s.turn("cee", "c1", &[("c.txt", "theirs\n")]);
    s.turn("bee", "b1", &[("b.txt", "theirs\n")]);
    s.turn("bee", "b2", &[("b2.txt", "theirs too\n")]);

    let result = s.merge_as("mine");
    assert_refused_for(&result, "bee,cee", "(b.txt and 2 more)");
}

#[test]
fn merge_goes_ahead_once_the_other_chats_work_is_committed() {
    let s = Shared::new();
    s.turn("mine", "one", &[("a.txt", "my work\n")]);
    s.turn("other", "theirs", &[("b.txt", "finished\n")]);
    assert_refused_for(&s.merge_as("mine"), "other", "(b.txt)");

    // The other chat commits its own file, as the message asks.
    git_checked(&s.wt, &["add", "--", "b.txt"]).unwrap();
    git_checked(
        &s.wt,
        &[
            "-c",
            "user.name=Test User",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "their work",
        ],
    )
    .unwrap();

    let result = s.merge_as("mine");
    assert_eq!(result.status, MergeOutcome::Merged, "{:?}", result.reason);
    // The merging chat's own unsaved work went in with it.
    assert_eq!(
        std::fs::read_to_string(s.repo.root.join("a.txt")).unwrap(),
        "my work\n"
    );
    assert!(s.on_main("b.txt"));
}

#[test]
fn the_merging_chats_own_unsaved_work_still_goes_in() {
    let s = Shared::new();
    // Another chat works in its own worktree of the same repository.
    let elsewhere = s.repo.add_worktree("mc/elsewhere", "main");
    s.store.begin_test_turn("other", &elsewhere, "theirs");
    std::fs::write(elsewhere.join("b.txt"), "half finished\n").unwrap();
    s.store.finish_test_turn("other", &elsewhere, "theirs");
    // This chat's turn, plus a file nobody's turn recorded.
    s.turn("mine", "one", &[("a.txt", "my work\n")]);
    std::fs::write(s.wt.join("by-hand.txt"), "typed in the editor\n").unwrap();

    let result = s.merge_as("mine");
    assert_eq!(result.status, MergeOutcome::Merged, "{:?}", result.reason);
    assert!(s.on_main("a.txt") && s.on_main("by-hand.txt"));
    assert!(!s.on_main("b.txt"));
    assert_eq!(
        std::fs::read_to_string(elsewhere.join("b.txt")).unwrap(),
        "half finished\n"
    );
}

#[test]
fn merge_refuses_while_another_chat_is_mid_turn_in_the_folder() {
    // Whether or not anything has changed yet: its next write would land in
    // the middle of the merge.
    for dirty in [false, true] {
        let s = Shared::new();
        if dirty {
            s.turn("mine", "one", &[("a.txt", "my work\n")]);
        } else {
            commit_file(&s.wt, "a.txt", "my work\n", "mine");
        }
        s.store.begin_test_turn("other", &s.wt, "running");
        let before = s.state();

        let result = s.merge_as("mine");
        assert_eq!(result.status, MergeOutcome::Blocked);
        assert_eq!(
            result.reason.as_deref().unwrap(),
            "Cannot merge: another chat is working in this folder right now. Wait for its turn to end. [chats:other]"
        );
        assert_eq!(s.state(), before);
        assert!(!s.on_main("a.txt"));

        // Its turn ends having changed nothing, and the merge goes ahead.
        s.store.finish_test_turn("other", &s.wt, "running");
        let result = s.merge_as("mine");
        assert_eq!(result.status, MergeOutcome::Merged, "{:?}", result.reason);
        assert!(s.on_main("a.txt"));
    }
}

#[test]
fn a_file_both_chats_changed_blocks_the_merge() {
    // Shell commands write without reporting, so whose lines are whose is
    // unknown: the other chat's part may be half finished.
    let s = Shared::new();
    s.turn("mine", "one", &[("a.txt", "my work\n")]);
    s.turn("other", "theirs", &[("a.txt", "my work\ntheir line\n")]);
    s.turn(
        "mine",
        "two",
        &[("a.txt", "my work\ntheir line\nmore of mine\n")],
    );

    let result = s.merge_as("mine");
    assert_refused_for(&result, "other", "(a.txt)");
    assert_eq!(s.read("a.txt"), "my work\ntheir line\nmore of mine\n");
}

#[test]
fn turns_that_ran_at_once_cannot_be_told_apart_so_merge_refuses() {
    let s = Shared::new();
    s.store.begin_test_turn("mine", &s.wt, "one");
    s.store.begin_test_turn("other", &s.wt, "theirs");
    std::fs::write(s.wt.join("a.txt"), "written while both ran\n").unwrap();
    s.store.finish_test_turn("mine", &s.wt, "one");
    s.store.finish_test_turn("other", &s.wt, "theirs");

    assert_refused_for(&s.merge_as("mine"), "other", "(a.txt)");

    // Committing settles it, as the message says.
    s.commit_all("keep it");
    let result = s.merge_as("mine");
    assert_eq!(result.status, MergeOutcome::Merged, "{:?}", result.reason);
}

#[test]
fn work_another_chat_took_back_or_moved_away_does_not_block() {
    let s = Shared::new();
    commit_file(&s.wt, "shared.txt", "original\n", "shared");
    s.turn("mine", "one", &[("a.txt", "my work\n")]);
    s.turn(
        "other",
        "t1",
        &[("b.txt", "scratch\n"), ("shared.txt", "their edit\n")],
    );
    // It deletes its new file and puts the other one back.
    s.store.begin_test_turn("other", &s.wt, "t2");
    std::fs::remove_file(s.wt.join("b.txt")).unwrap();
    std::fs::write(s.wt.join("shared.txt"), "original\n").unwrap();
    s.store.finish_test_turn("other", &s.wt, "t2");

    let result = s.merge_as("mine");
    assert_eq!(result.status, MergeOutcome::Merged, "{:?}", result.reason);
    assert!(s.on_main("a.txt") && !s.on_main("b.txt"));
}

#[test]
fn committed_work_does_not_block_when_the_file_is_edited_again_later() {
    // The other chat's result was committed, then this chat committed more on
    // top and has a new unsaved edit. The branch already holds their work,
    // even though the latest commit no longer matches what they wrote.
    let s = Shared::new();
    s.turn("other", "theirs", &[("a.txt", "their work\n")]);
    // A commit only counts once the clock shows it came after the turn began,
    // and commit times are whole seconds.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    s.commit_all("their work");
    s.turn("mine", "one", &[("a.txt", "their work\nmine\n")]);
    s.commit_all("mine on top");
    s.turn("mine", "two", &[("a.txt", "their work\nmine\nmore\n")]);

    let result = s.merge_as("mine");
    assert_eq!(result.status, MergeOutcome::Merged, "{:?}", result.reason);
    assert_eq!(
        std::fs::read_to_string(s.repo.root.join("a.txt")).unwrap(),
        "their work\nmine\nmore\n"
    );
}

#[test]
fn a_turn_whose_recording_failed_blocks_every_unsaved_file() {
    let s = Shared::new();
    s.turn("mine", "one", &[("a.txt", "my work\n")]);
    s.turn("other", "theirs", &[("b.txt", "half finished\n")]);
    // The other chat's turn lost its snapshots, so any file could be its work.
    let path = s
        .repo
        .dir
        .join("checkpoints/other/turns")
        .join("theirs.json");
    let mut saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    saved["turn"]["before"] = serde_json::Value::Null;
    saved["turn"]["after"] = serde_json::Value::Null;
    saved["turn"]["error"] = "snapshot failed".into();
    std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();

    let result = s.merge_as("mine");
    assert_refused_for(&result, "other", "(a.txt and 1 more)");
}

#[test]
fn a_chat_alone_in_its_folder_merges_as_before() {
    let s = Shared::new();
    s.turn("mine", "one", &[("a.txt", "my work\n")]);
    s.turn("mine", "two", &[("b.txt", "more of mine\n")]);
    // A clean folder never needs the check at all.
    let result = s.merge_as("mine");
    assert_eq!(result.status, MergeOutcome::Merged, "{:?}", result.reason);
    assert!(result.removed);
    assert!(s.on_main("a.txt") && s.on_main("b.txt"));
}

#[test]
fn the_blocking_reason_reaches_the_caller_before_anything_is_staged() {
    let repo = TempRepo::new();
    let wt = repo.add_worktree("mc/blocked", "main");
    std::fs::write(wt.join("a.txt"), "unsaved\n").unwrap();
    let result = merge_back_core(
        &repo.root,
        &wt,
        "main",
        "merge",
        &[],
        &|| false,
        &|root| {
            assert!(same_path(root, &wt));
            assert_eq!(git_out(root, &["diff", "--cached", "--name-only"]), "");
            Ok(Some("Cannot merge: reason [chats:x]".into()))
        },
        false,
    )
    .unwrap();
    assert_eq!(result.status, MergeOutcome::Blocked);
    assert_eq!(
        result.reason.as_deref(),
        Some("Cannot merge: reason [chats:x]")
    );
    assert_eq!(git_out(&wt, &["diff", "--cached", "--name-only"]), "");
    assert!(wt.exists());
}
