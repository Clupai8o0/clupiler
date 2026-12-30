use super::tests::example;
#[cfg(unix)]
use super::tests::executable;
use super::tests_archive::tar_bytes;
use super::*;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::time::{Duration, Instant};
use tempfile::tempdir;

const PROGRAM: &str = if cfg!(windows) {
    "program.exe"
} else {
    "program"
};
const BIN_PROGRAM: &str = if cfg!(windows) {
    "bin/program.exe"
} else {
    "bin/program"
};

#[test]
fn checked_tar_gz_installs_atomically_reuses_and_cleans_wrong_checksums() {
    let bytes = tar_bytes(BIN_PROGRAM, None);
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gzip.write_all(&bytes).unwrap();
    let bytes = gzip.finish().unwrap();
    let hash = format!("{:x}", Sha256::digest(&bytes));
    let entry = json!({"agents":[{"id":"example","name":"Example","version":"1.0.0","distribution":{"binary":{registry::platform():{
        "archive":"https://example.org/program.tar.gz","sha256":hash,"cmd":format!("./{BIN_PROGRAM}")}}}}]});
    let mut entry = registry::parse(&serde_json::to_vec(&entry).unwrap(), &registry::platform())
        .unwrap()
        .remove(0);
    let dir = tempdir().unwrap();
    let download = |_: &str, file: &mut fs::File, sum: &str| {
        install::download(
            &bytes[..],
            file,
            sum,
            Instant::now() + Duration::from_secs(2),
        )
    };
    let program = install::install_binary(dir.path(), &entry, download).unwrap();
    assert_eq!(fs::read(&program).unwrap(), b"fixture");
    assert!(!format!("{program:?}").contains("/./"), "{program:?}");
    assert_eq!(
        install::install_binary(dir.path(), &entry, |_, _, _| panic!("already installed")).unwrap(),
        program
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&program).unwrap().permissions().mode() & 0o777,
            0o755
        );
    }
    entry.version = "2.0.0".into();
    entry.checksum = Some("00".repeat(32));
    assert_eq!(
        install::install_binary(dir.path(), &entry, download).unwrap_err(),
        "The download doesn't match the registry's checksum, so it was not installed."
    );
    assert!(!dir.path().join("agents/example/2.0.0").exists());
    assert_eq!(
        fs::read_dir(dir.path().join("agents/example"))
            .unwrap()
            .count(),
        1
    );
}

#[cfg(unix)]
#[test]
fn prepared_child_runs_without_our_environment_or_provider_settings() {
    let dir = tempdir().unwrap();
    let program = dir.path().join("program");
    executable(&program);
    let mut agent = read_agent(&example()).unwrap();
    agent.command = program.to_string_lossy().into_owned();
    let mut cmd = Command::new(&program);
    prepare(&mut cmd, launch_environment(&agent));
    let env: HashMap<_, _> = cmd
        .get_envs()
        .filter_map(|(k, v)| {
            v.map(|v| {
                (
                    k.to_string_lossy().into_owned(),
                    v.to_string_lossy().into_owned(),
                )
            })
        })
        .collect();
    assert!(!env
        .keys()
        .any(|k| k.to_ascii_uppercase().starts_with("MONOCODE_")
            || k.to_ascii_uppercase().starts_with("CLUPILER_")));
    assert!(!env.contains_key("CODEX_HOME"));
    assert!(!env.contains_key("CLAUDE_CONFIG_DIR"));
    let output = cmd.output().unwrap();
    assert!(output.status.success());
    assert_eq!(output.stdout, b"ready\n");
}

#[test]
fn failed_unpack_and_plain_program_leave_no_partial_install() {
    let dir = tempdir().unwrap();
    let bytes = b"program";
    let value = json!({"agents":[{"id":"plain","name":"Plain","version":"1.0.0","distribution":{"binary":{registry::platform():{
        "archive":"https://example.org/program","cmd":BIN_PROGRAM,"sha256":format!("{:x}",Sha256::digest(bytes))}}}}]});
    let mut entry = registry::parse(&serde_json::to_vec(&value).unwrap(), &registry::platform())
        .unwrap()
        .remove(0);
    let fetch = |_: &str, file: &mut fs::File, checksum: &str| {
        install::download(
            &bytes[..],
            file,
            checksum,
            Instant::now() + Duration::from_secs(2),
        )
    };
    let path = install::install_binary(dir.path(), &entry, fetch).unwrap();
    assert_eq!(fs::read(path).unwrap(), bytes);
    entry.version = "2.0.0".into();
    entry.archive = Some("https://example.org/broken.tar.gz".into());
    assert!(install::install_binary(dir.path(), &entry, fetch).is_err());
    assert!(!dir.path().join("agents/plain/2.0.0").exists());
    assert_eq!(
        fs::read_dir(dir.path().join("agents/plain"))
            .unwrap()
            .count(),
        1
    );
}

#[test]
fn existing_installations_verify_the_registry_identity_and_program() {
    let dir = tempdir().unwrap();
    let bytes = b"fixture";
    let value = json!({"agents":[{"id":"example","name":"Example","version":"1.0.0","distribution":{"binary":{registry::platform():{
        "archive":"https://example.org/program","cmd":PROGRAM,"sha256":format!("{:x}",Sha256::digest(bytes))}}}}]});
    let entry = registry::parse(&serde_json::to_vec(&value).unwrap(), &registry::platform())
        .unwrap()
        .remove(0);
    let fetch = |_: &str, file: &mut fs::File, checksum: &str| {
        install::download(
            &bytes[..],
            file,
            checksum,
            Instant::now() + Duration::from_secs(2),
        )
    };
    let program = install::install_binary(dir.path(), &entry, fetch).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&program, fs::Permissions::from_mode(0o644)).unwrap();
        install::install_binary(dir.path(), &entry, |_, _, _| {
            panic!("reuse should restore executable mode")
        })
        .unwrap();
        assert_eq!(
            fs::metadata(&program).unwrap().permissions().mode() & 0o777,
            0o755
        );
    }
    let mut changed = entry.clone();
    changed.checksum = Some("00".repeat(32));
    assert!(
        install::install_binary(dir.path(), &changed, |_, _, _| panic!(
            "existing copy must be checked"
        ))
        .is_err()
    );
    let manifest = program.parent().unwrap().join(".clupiler-install.json");
    let saved = fs::read(&manifest).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&manifest, fs::Permissions::from_mode(0o666)).unwrap();
        assert!(
            install::install_binary(dir.path(), &entry, |_, _, _| panic!("untrusted manifest"))
                .is_err()
        );
        fs::set_permissions(&manifest, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let mut identity: Value = serde_json::from_slice(&saved).unwrap();
    identity["id"] = json!("EXAMPLE");
    store::atomic_write(&manifest, &serde_json::to_vec(&identity).unwrap()).unwrap();
    assert!(
        install::install_binary(dir.path(), &entry, |_, _, _| panic!(
            "wrong registry identity"
        ))
        .is_err()
    );
    store::atomic_write(&manifest, &saved).unwrap();
    fs::write(&program, b"modified").unwrap();
    assert!(
        install::install_binary(dir.path(), &entry, |_, _, _| panic!("modified program")).is_err()
    );
}

#[test]
fn downloads_do_not_hold_the_approved_list_lock() {
    let dir = tempdir().unwrap();
    let root = dir.path().to_owned();
    let bytes = b"fixture";
    let value = json!({"agents":[{"id":"download","name":"Download","version":"1.0.0","distribution":{"binary":{registry::platform():{
        "archive":"https://example.org/program","cmd":PROGRAM,"sha256":format!("{:x}",Sha256::digest(bytes))}}}}]});
    let entry = registry::parse(&serde_json::to_vec(&value).unwrap(), &registry::platform())
        .unwrap()
        .remove(0);
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        install::install_binary(&root, &entry, |_, file, checksum| {
            started_tx.send(()).unwrap();
            resume_rx.recv().unwrap();
            install::download(
                &bytes[..],
                file,
                checksum,
                Instant::now() + Duration::from_secs(2),
            )
        })
    });
    started_rx.recv().unwrap();
    let available = crate::file_lock::FileLock::require(
        &dir.path().join("agents.lock"),
        Duration::from_millis(200),
    );
    let unlocked = available.is_ok();
    drop(available);
    resume_tx.send(()).unwrap();
    worker.join().unwrap().unwrap();
    assert!(unlocked);
}

#[test]
fn install_recovers_an_uncommitted_removal_before_creating_directories() {
    let dir = tempdir().unwrap();
    let bytes = b"fixture";
    let value = json!({"agents":[{"id":"example","name":"Example","version":"1.0.0","distribution":{"binary":{registry::platform():{
        "archive":"https://example.org/program","cmd":PROGRAM,"sha256":format!("{:x}",Sha256::digest(bytes))}}}}]});
    let entry = registry::parse(&serde_json::to_vec(&value).unwrap(), &registry::platform())
        .unwrap()
        .remove(0);
    let program = install::install_binary(dir.path(), &entry, |_, file, checksum| {
        install::download(
            &bytes[..],
            file,
            checksum,
            Instant::now() + Duration::from_secs(2),
        )
    })
    .unwrap();
    let mut agent = read_agent(&example()).unwrap();
    agent.command = program.to_string_lossy().into_owned();
    agent.registry = Some(RegistrySource {
        id: "example".into(),
        version: "1.0.0".into(),
    });
    store::save(dir.path(), agent.clone()).unwrap();
    let pending =
        removed::PendingRemoval::stage(&dir.path().join("agents/example"), "example", &agent.id)
            .unwrap();
    std::mem::forget(pending);
    assert!(!program.exists());
    assert_eq!(
        install::install_binary(dir.path(), &entry, |_, _, _| panic!(
            "recover the existing copy"
        ))
        .unwrap(),
        program
    );
}

#[test]
fn different_registry_identities_cannot_share_a_version_directory() {
    let dir = tempdir().unwrap();
    let bytes = b"fixture";
    let value = json!({"agents":[{"id":"example","name":"Example","version":"1.0.0","distribution":{"binary":{registry::platform():{
        "archive":"https://example.org/program","cmd":PROGRAM,"sha256":format!("{:x}",Sha256::digest(bytes))}}}}]});
    let entry = registry::parse(&serde_json::to_vec(&value).unwrap(), &registry::platform())
        .unwrap()
        .remove(0);
    let program = install::install_binary(dir.path(), &entry, |_, file, checksum| {
        install::download(
            &bytes[..],
            file,
            checksum,
            Instant::now() + Duration::from_secs(2),
        )
    })
    .unwrap();
    let mixed = dir.path().join("agents/EXAMPLE/1.0.0");
    if !mixed.exists() {
        fs::create_dir_all(&mixed).unwrap();
        fs::copy(&program, mixed.join(PROGRAM)).unwrap();
        fs::copy(
            program.parent().unwrap().join(".clupiler-install.json"),
            mixed.join(".clupiler-install.json"),
        )
        .unwrap();
    }
    let mut other = entry;
    other.id = "EXAMPLE".into();
    other.version = "2.0.0".into();
    assert!(
        install::install_binary(dir.path(), &other, |_, _, _| panic!(
            "folder identity must be checked first"
        ))
        .is_err()
    );
    assert_eq!(fs::read(program).unwrap(), b"fixture");
}
