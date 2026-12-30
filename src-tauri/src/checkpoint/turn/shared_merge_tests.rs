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

    run_git(&f.repo, &["commit", "-am", "make executable"]).unwrap();
    f.write("run.sh", "#!/bin/sh\necho next\n");
    run_git(&f.repo, &["commit", "-am", "next version"]).unwrap();
    f.write("run.sh", "#!/bin/sh\necho latest\n");
    assert_eq!(f.store.check_shared_merge("mine", &f.repo).unwrap(), None);
}
