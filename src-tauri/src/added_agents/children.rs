use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

static RECORDING: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
struct Record {
    pid: u32,
    identity: String,
    parent: u32,
    parent_identity: String,
}

pub(crate) struct ChildRecord(PathBuf, String);

impl ChildRecord {
    pub(crate) fn finished(self) {
        let _lock = RECORDING.lock().unwrap_or_else(|e| e.into_inner());
        let current = super::store::read_private(&self.0, 4096)
            .ok()
            .flatten()
            .and_then(|(bytes, _)| serde_json::from_slice::<Record>(&bytes).ok());
        if current.is_some_and(|record| record.identity == self.1) {
            let _ = fs::remove_file(self.0);
        }
    }
}

fn identity(pid: u32) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let fields = stat.rsplit_once(')')?.1;
        let start = fields.split_whitespace().nth(19)?;
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        Some(format!("{}:{pid}:{start}", boot.trim()))
    }
    #[cfg(not(target_os = "linux"))]
    crate::resources::identity(pid)
}

fn alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        unsafe {
            libc::kill(pid as i32, 0) == 0
                || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

fn private_directory(path: &Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    if !meta.is_dir() || meta.is_symlink() {
        return false;
    }
    #[cfg(windows)]
    if !super::windows::private_directory(path) {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            return false;
        }
    }
    true
}

fn tracking_dir(base: &Path, create: bool) -> Option<PathBuf> {
    let path = base.join("agents-running");
    if create {
        #[cfg(unix)]
        let builder = {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = fs::DirBuilder::new();
            builder.mode(0o700);
            builder
        };
        #[cfg(not(unix))]
        let builder = fs::DirBuilder::new();
        match builder.create(&path) {
            Ok(()) => {
                #[cfg(windows)]
                super::windows::secure_directory(&path).ok()?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return None,
        }
    }
    if !private_directory(&path) {
        return None;
    }
    let real = path.canonicalize().ok()?;
    (real == base.canonicalize().ok()?.join("agents-running")).then_some(real)
}

pub(crate) fn remember(app: &AppHandle, pid: u32) -> Option<ChildRecord> {
    let parent = std::process::id();
    let record = Record {
        pid,
        identity: identity(pid)?,
        parent,
        parent_identity: identity(parent)?,
    };
    let dir = tracking_dir(&super::data_dir(app).ok()?, true)?;
    let path = dir.join(format!("{pid}.json"));
    let _lock = RECORDING.lock().unwrap_or_else(|e| e.into_inner());
    super::store::atomic_write(&path, &serde_json::to_vec(&record).ok()?).ok()?;
    Some(ChildRecord(path, record.identity))
}

pub(crate) fn reap(app: &AppHandle) {
    let Ok(dir) = super::data_dir(app) else {
        return;
    };
    std::thread::spawn(move || {
        if let Ok(_lock) = super::store::lock(&dir) {
            let _ = super::removed::cleanup(&dir, &|p| fs::remove_dir_all(p));
        }
        if let Some(dir) = tracking_dir(&dir, false) {
            sweep(&dir, identity, alive, stop_recorded);
        }
    });
}

fn sweep(
    dir: &Path,
    identity: impl Fn(u32) -> Option<String>,
    alive: impl Fn(u32) -> bool,
    terminate: impl Fn(u32, &str),
) {
    if !private_directory(dir) {
        return;
    }
    let _lock = RECORDING.lock().unwrap_or_else(|e| e.into_inner());
    let Ok(files) = fs::read_dir(dir) else { return };
    for file in files.take(1000).flatten() {
        let path = file.path();
        if !file.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let record = super::store::read_private(&path, 4096)
            .ok()
            .flatten()
            .and_then(|(v, _)| serde_json::from_slice::<Record>(&v).ok());
        let Some(record) = record else { continue };
        if record.pid <= 1
            || record.parent <= 1
            || record.pid > i32::MAX as u32
            || record.parent > i32::MAX as u32
            || path.file_name().and_then(|s| s.to_str())
                != Some(format!("{}.json", record.pid).as_str())
        {
            continue;
        }
        let child = identity(record.pid);
        if child.as_deref() != Some(&record.identity) {
            if child.is_some() || !alive(record.pid) {
                let _ = fs::remove_file(path);
            }
            continue;
        }
        let parent = identity(record.parent);
        if parent.as_deref() != Some(&record.parent_identity)
            && (parent.is_some() || !alive(record.parent))
        {
            terminate(record.pid, &record.identity);
            // Keep the record until the next launch confirms the tree's leader is gone.
        }
    }
}

fn stop_recorded(pid: u32, expected: &str) {
    #[cfg(unix)]
    {
        if identity(pid).as_deref() != Some(expected) {
            return;
        }
        unsafe {
            libc::kill(-(pid as i32), libc::SIGTERM);
            libc::kill(pid as i32, libc::SIGTERM);
        }
        let expected = expected.to_owned();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(2));
            let now = identity(pid);
            if now.as_deref() == Some(expected.as_str()) {
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                    libc::kill(pid as i32, libc::SIGKILL);
                }
            } else if now.is_none() && !alive(pid) {
                // The leader left, but what it started may have ignored the first signal. No new
                // process gets this number while its group is still there.
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
        });
    }
    #[cfg(not(unix))]
    let _ = (pid, expected);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn recorded_children_are_reaped_only_after_their_exact_parent_is_gone() {
        let dir = tempdir().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        }
        for (pid, parent) in [(10, 20), (11, 21), (12, 22), (13, 23)] {
            let record = Record {
                pid,
                identity: format!("child-{pid}"),
                parent,
                parent_identity: format!("parent-{parent}"),
            };
            super::super::store::atomic_write(
                &dir.path().join(format!("{pid}.json")),
                &serde_json::to_vec(&record).unwrap(),
            )
            .unwrap();
        }
        let killed = Mutex::new(Vec::new());
        sweep(
            dir.path(),
            |pid| match pid {
                10 | 11 | 13 => Some(format!("child-{pid}")),
                12 => Some("reused-child-pid".into()),
                20 => Some("parent-20".into()),
                21 => Some("reused-parent-pid".into()),
                _ => None,
            },
            |pid| pid == 23,
            |pid, _| killed.lock().unwrap().push(pid),
        );
        assert_eq!(*killed.lock().unwrap(), [11]);
        assert!(!dir.path().join("12.json").exists());
        assert!(dir.path().join("10.json").exists());
    }

    #[cfg(unix)]
    #[test]
    fn what_a_stopped_leader_started_is_stopped_too() {
        use std::io::{BufRead, BufReader};
        use std::os::unix::process::CommandExt;
        let mut leader = std::process::Command::new("/bin/sh")
            .args(["-c", "(trap '' TERM; echo ready; exec sleep 60) & wait"])
            .process_group(0)
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(leader.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert_eq!(line, "ready\n");
        let pid = leader.id();
        stop_recorded(pid, &identity(pid).unwrap());
        leader.wait().unwrap();
        let group_is_there = || unsafe { libc::kill(-(pid as i32), 0) == 0 };
        assert!(group_is_there());
        for _ in 0..200 {
            if !group_is_there() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("the process it started is still running");
    }

    #[cfg(unix)]
    #[test]
    fn process_identity_is_stable_for_this_process() {
        let pid = std::process::id();
        assert!(identity(pid).is_some());
        assert_eq!(identity(pid), identity(pid));
    }

    #[cfg(unix)]
    #[test]
    fn tracking_directories_and_records_must_be_private_and_owned() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let tracking = tracking_dir(dir.path(), true).unwrap();
        let record = Record {
            pid: 10,
            identity: "known".into(),
            parent: 20,
            parent_identity: "gone".into(),
        };
        let path = tracking.join("10.json");
        super::super::store::atomic_write(&path, &serde_json::to_vec(&record).unwrap()).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
        sweep(
            &tracking,
            |pid| {
                if pid == 10 {
                    Some("known".into())
                } else {
                    None
                }
            },
            |_| false,
            |_, _| panic!("untrusted record"),
        );
        fs::remove_file(&path).unwrap();
        fs::remove_dir(&tracking).unwrap();
        std::os::unix::fs::symlink(outside.path(), &tracking).unwrap();
        assert!(tracking_dir(dir.path(), false).is_none());
    }
}
