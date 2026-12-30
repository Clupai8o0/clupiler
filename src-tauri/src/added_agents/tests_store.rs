use super::tests::{example, mark_managed};
use super::*;
use serde_json::json;
use std::fs;
use tempfile::tempdir;

#[test]
fn the_largest_valid_list_still_loads_and_can_be_replaced() {
    let dir = tempdir().unwrap();
    let mut input = example();
    input["name"] = json!("界".repeat(60));
    input["command"] = json!(format!("/{}", "界".repeat(1023)));
    input["args"] = json!(vec!["界".repeat(1000); 40]);
    input["vars"] = serde_json::to_value(
        (0..20)
            .map(|n| (format!("SETTING_{n}"), "界".repeat(500)))
            .collect::<BTreeMap<_, _>>(),
    )
    .unwrap();
    let agents: Vec<_> = (0..50)
        .map(|n| {
            let mut value = input.clone();
            value["id"] = json!(format!("acp-{n}"));
            read_agent(&value).unwrap()
        })
        .collect();
    let bytes = serde_json::to_vec(&json!({"version":1,"agents":agents})).unwrap();
    assert!(bytes.len() > 4 * 1024 * 1024);
    store::atomic_write(&dir.path().join("agents.json"), &bytes).unwrap();
    assert_eq!(store::load(dir.path()).unwrap().len(), 50);
    let mut replacement = agents[0].clone();
    replacement.name = "Changed".into();
    assert_eq!(store::save(dir.path(), replacement).unwrap().len(), 50);
    assert_eq!(store::remove(dir.path(), "acp-0").unwrap().len(), 49);
}

#[cfg(unix)]
#[test]
fn approved_files_must_be_regular_private_files_and_never_links() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let outside = dir.path().join("outside.json");
    let bytes = serde_json::to_vec(&json!({"version":1,"agents":[example()]})).unwrap();
    store::atomic_write(&outside, &bytes).unwrap();
    let data = dir.path().join("data");
    fs::create_dir(&data).unwrap();
    let path = data.join("agents.json");
    std::os::unix::fs::symlink(&outside, &path).unwrap();
    assert!(store::load(&data).is_err());
    assert!(store::save(&data, read_agent(&example()).unwrap()).is_err());
    assert_eq!(fs::read(&outside).unwrap(), bytes);
    assert!(path.symlink_metadata().unwrap().is_symlink());
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(store::load(&data).is_err());
    fs::remove_dir(&path).unwrap();
    fs::hard_link(&outside, &path).unwrap();
    assert!(store::load(&data).is_err());
    assert!(store::save(&data, read_agent(&example()).unwrap()).is_err());
    fs::remove_file(&path).unwrap();
    store::atomic_write(&path, &bytes).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(store::load(&data).is_err());
}

#[cfg(unix)]
#[test]
fn failed_installation_cleanup_keeps_the_approved_entry_for_retry() {
    let dir = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let program = outside.path().join("example/1.0.0/program");
    fs::create_dir_all(program.parent().unwrap()).unwrap();
    fs::write(&program, b"fixture").unwrap();
    mark_managed(&program, "example", "1.0.0");
    std::os::unix::fs::symlink(outside.path(), dir.path().join("agents")).unwrap();
    let mut agent = read_agent(&example()).unwrap();
    agent.registry = Some(RegistrySource {
        id: "example".into(),
        version: "1.0.0".into(),
    });
    store::save(dir.path(), agent.clone()).unwrap();
    assert!(store::remove(dir.path(), &agent.id).is_err());
    assert_eq!(store::load(dir.path()).unwrap(), [agent]);
    assert!(program.exists());
}

#[test]
fn removal_resolves_bare_commands_before_deleting_shared_installations() {
    let dir = tempdir().unwrap();
    let program = dir.path().join("agents/example/1.0.0/program");
    fs::create_dir_all(program.parent().unwrap()).unwrap();
    fs::write(&program, b"fixture").unwrap();
    mark_managed(&program, "example", "1.0.0");
    let mut first = read_agent(&example()).unwrap();
    first.registry = Some(RegistrySource {
        id: "example".into(),
        version: "1.0.0".into(),
    });
    let mut manual = read_agent(&example()).unwrap();
    manual.id = "acp-manual".into();
    manual.command = "program".into();
    store::save(dir.path(), first.clone()).unwrap();
    store::save(dir.path(), manual.clone()).unwrap();
    let resolve = |_: &str| Some(program.clone());
    assert_eq!(
        store::remove_with(dir.path(), &first.id, resolve).unwrap(),
        [manual.clone()]
    );
    assert!(program.exists());
    store::remove_with(dir.path(), &manual.id, resolve).unwrap();
    assert!(!program.exists());
}

#[test]
fn removal_preserves_installations_used_as_another_agents_script() {
    let dir = tempdir().unwrap();
    let program = dir.path().join("agents/example/1.0.0/program");
    fs::create_dir_all(program.parent().unwrap()).unwrap();
    fs::write(&program, b"fixture").unwrap();
    mark_managed(&program, "example", "1.0.0");
    let mut agent = read_agent(&example()).unwrap();
    agent.registry = Some(RegistrySource {
        id: "example".into(),
        version: "1.0.0".into(),
    });
    let mut wrapper = read_agent(&example()).unwrap();
    wrapper.id = "acp-wrapper".into();
    wrapper.command = "node".into();
    wrapper.args = vec![program.to_string_lossy().into_owned()];
    store::save(dir.path(), agent.clone()).unwrap();
    store::save(dir.path(), wrapper.clone()).unwrap();
    assert_eq!(
        store::remove_with(dir.path(), &agent.id, |_| None).unwrap(),
        [wrapper.clone()]
    );
    assert!(program.exists());
    store::remove_with(dir.path(), &wrapper.id, |_| None).unwrap();
    assert!(!program.exists());
}

#[test]
fn saving_an_installation_removed_after_installation_is_refused() {
    let dir = tempdir().unwrap();
    let program = dir.path().join("agents/example/2.0.0/program");
    fs::create_dir_all(program.parent().unwrap()).unwrap();
    fs::write(&program, b"fixture").unwrap();
    mark_managed(&program, "example", "2.0.0");
    let mut old = read_agent(&example()).unwrap();
    old.registry = Some(RegistrySource {
        id: "example".into(),
        version: "1.0.0".into(),
    });
    store::save(dir.path(), old.clone()).unwrap();
    let mut next = old.clone();
    next.id = "acp-next".into();
    next.command = program.to_string_lossy().into_owned();
    next.registry.as_mut().unwrap().version = "2.0.0".into();
    store::remove(dir.path(), &old.id).unwrap();
    assert!(!program.exists());
    assert!(store::save(dir.path(), next).is_err());
    assert!(store::load(dir.path()).unwrap().is_empty());
}

#[test]
fn launch_rechecks_the_current_approval_after_resolution() {
    let dir = tempdir().unwrap();
    let original = read_agent(&example()).unwrap();
    store::save(dir.path(), original.clone()).unwrap();
    assert_eq!(while_approved_at(dir.path(), &original, || Ok(7)), Ok(7));
    let mut edited = original.clone();
    edited.args.push("changed".into());
    store::save(dir.path(), edited).unwrap();
    assert!(
        while_approved_at(dir.path(), &original, || -> Result<(), String> {
            panic!("old approval must not launch")
        })
        .is_err()
    );
    store::remove(dir.path(), &original.id).unwrap();
    assert!(
        while_approved_at(dir.path(), &original, || -> Result<(), String> {
            panic!("removed agent must not launch")
        })
        .is_err()
    );
}

#[test]
fn writes_wait_for_the_shared_file_lock() {
    let dir = tempdir().unwrap();
    let path = dir.path().to_owned();
    let held = crate::file_lock::FileLock::require(
        &path.join("agents.lock"),
        std::time::Duration::from_secs(1),
    )
    .unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        tx.send(store::save(&path, read_agent(&example()).unwrap()))
            .unwrap();
    });
    assert!(rx
        .recv_timeout(std::time::Duration::from_millis(50))
        .is_err());
    drop(held);
    assert_eq!(
        rx.recv_timeout(std::time::Duration::from_secs(30))
            .unwrap()
            .unwrap()
            .len(),
        1
    );
    worker.join().unwrap();
}

#[test]
fn removing_a_manual_command_preserves_unmanaged_files() {
    let dir = tempdir().unwrap();
    let program = dir.path().join("agents/tools/program");
    fs::create_dir_all(program.parent().unwrap()).unwrap();
    fs::write(&program, b"unmanaged").unwrap();
    let mut agent = read_agent(&example()).unwrap();
    agent.command = program.to_string_lossy().into_owned();
    store::save(dir.path(), agent.clone()).unwrap();
    assert!(store::remove(dir.path(), &agent.id).unwrap().is_empty());
    assert_eq!(fs::read(program).unwrap(), b"unmanaged");
}

#[cfg(unix)]
#[test]
fn failed_list_write_restores_a_staged_installation() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let program = dir.path().join("agents/example/1.0.0/program");
    fs::create_dir_all(program.parent().unwrap()).unwrap();
    fs::write(&program, b"fixture").unwrap();
    mark_managed(&program, "example", "1.0.0");
    let mut agent = read_agent(&example()).unwrap();
    agent.registry = Some(RegistrySource {
        id: "example".into(),
        version: "1.0.0".into(),
    });
    store::save(dir.path(), agent.clone()).unwrap();
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o500)).unwrap();
    let result = store::remove(dir.path(), &agent.id);
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    assert!(result.is_err());
    assert!(program.exists());
    assert_eq!(store::load(dir.path()).unwrap(), [agent]);
}

#[test]
fn partial_deletion_stays_unapproved_and_is_retried_separately() {
    let dir = tempdir().unwrap();
    let program = dir.path().join("agents/example/1.0.0/program");
    fs::create_dir_all(program.parent().unwrap()).unwrap();
    fs::write(&program, b"fixture").unwrap();
    mark_managed(&program, "example", "1.0.0");
    let mut agent = read_agent(&example()).unwrap();
    agent.registry = Some(RegistrySource {
        id: "example".into(),
        version: "1.0.0".into(),
    });
    store::save(dir.path(), agent.clone()).unwrap();
    let deleted = store::remove_with_cleanup(
        dir.path(),
        &agent.id,
        |_| None,
        |pending| {
            fs::remove_file(pending.join("1.0.0/program"))?;
            Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
        },
    )
    .unwrap();
    assert!(deleted.is_empty());
    assert!(store::load(dir.path()).unwrap().is_empty());
    assert!(!program.exists());
    assert!(!dir.path().join("agents/example").exists());
    assert!(fs::read_dir(dir.path().join("agents")).unwrap().count() > 0);
    store::remove(dir.path(), &agent.id).unwrap();
    assert_eq!(fs::read_dir(dir.path().join("agents")).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn registry_cache_does_not_trust_linked_or_shared_files() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let bytes = serde_json::to_vec(&json!({"agents":[]})).unwrap();
    let target = outside.path().join("registry.json");
    store::atomic_write(&target, &bytes).unwrap();
    let cache = dir.path().join("agents-registry.json");
    std::os::unix::fs::symlink(&target, &cache).unwrap();
    assert!(registry::list_with(dir.path(), false, || Err("offline".into())).is_err());
    fs::remove_file(&cache).unwrap();
    store::atomic_write(&cache, &bytes).unwrap();
    fs::set_permissions(&cache, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(registry::list_with(dir.path(), false, || Err("offline".into())).is_err());
}

#[test]
fn an_interrupted_uncommitted_removal_restores_its_installation() {
    let dir = tempdir().unwrap();
    let program = dir.path().join("agents/example/1.0.0/program");
    fs::create_dir_all(program.parent().unwrap()).unwrap();
    fs::write(&program, b"fixture").unwrap();
    mark_managed(&program, "example", "1.0.0");
    let mut agent = read_agent(&example()).unwrap();
    agent.registry = Some(RegistrySource {
        id: "example".into(),
        version: "1.0.0".into(),
    });
    store::save(dir.path(), agent.clone()).unwrap();
    let staged =
        removed::PendingRemoval::stage(&dir.path().join("agents/example"), "example", &agent.id)
            .unwrap();
    std::mem::forget(staged);
    assert!(!program.exists());
    let _lock = store::lock(dir.path()).unwrap();
    removed::cleanup(dir.path(), &|p| fs::remove_dir_all(p)).unwrap();
    assert_eq!(fs::read(program).unwrap(), b"fixture");
}

#[test]
fn recovery_processes_every_removal_journal_in_a_large_directory() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("agents");
    fs::create_dir(&root).unwrap();
    for _ in 0..1005 {
        let pending = format!(".remove-{}", uuid::Uuid::new_v4());
        fs::create_dir(root.join(&pending)).unwrap();
        let marker = root.join(format!("{pending}.json"));
        fs::write(
            &marker,
            serde_json::to_vec(&json!({"version":1,"pending":pending,
            "registryId":"example","agentId":"acp-example","committed":true}))
            .unwrap(),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&marker, fs::Permissions::from_mode(0o600)).unwrap();
        }
    }
    let _lock = store::lock(dir.path()).unwrap();
    removed::cleanup(dir.path(), &|p| fs::remove_dir_all(p)).unwrap();
    assert_eq!(fs::read_dir(root).unwrap().count(), 0);
}

#[test]
fn a_committed_partial_removal_is_never_restored_when_an_id_is_reused() {
    let dir = tempdir().unwrap();
    let program = dir.path().join("agents/example/1.0.0/program");
    fs::create_dir_all(program.parent().unwrap()).unwrap();
    fs::write(&program, b"fixture").unwrap();
    mark_managed(&program, "example", "1.0.0");
    let mut agent = read_agent(&example()).unwrap();
    agent.registry = Some(RegistrySource {
        id: "example".into(),
        version: "1.0.0".into(),
    });
    store::save(dir.path(), agent.clone()).unwrap();
    store::remove_with_cleanup(
        dir.path(),
        &agent.id,
        |_| None,
        |p| {
            fs::remove_file(p.join("1.0.0/program"))?;
            Err(std::io::ErrorKind::PermissionDenied.into())
        },
    )
    .unwrap();
    store::atomic_write(
        &dir.path().join("agents.json"),
        &serde_json::to_vec(&json!({"version":1,"agents":[agent]})).unwrap(),
    )
    .unwrap();
    let _lock = store::lock(dir.path()).unwrap();
    removed::cleanup(dir.path(), &|_| {
        Err(std::io::ErrorKind::PermissionDenied.into())
    })
    .unwrap();
    assert!(!dir.path().join("agents/example").exists());
}
