use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex;

use super::{read_agent, AddedAgent, MAX_AGENTS};
use serde_json::{json, Value};

pub(super) static SAVING: Mutex<()> = Mutex::new(());
const READ: &str = "Could not read the saved agents. The file has been left unchanged.";
const WRITE: &str = "Could not save the agents";
// Covers all 50 valid agents, including three-byte text in every argument and setting.
const LIMIT: u64 = 16 * 1024 * 1024;

pub(super) struct AgentsLock {
    _thread: std::sync::MutexGuard<'static, ()>,
    _file: crate::file_lock::FileLock,
}

pub(super) fn lock(dir: &Path) -> Result<AgentsLock, String> {
    let thread = SAVING.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(dir).map_err(|_| WRITE)?;
    #[cfg(windows)]
    super::windows::secure_directory(dir).map_err(|_| WRITE)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = fs::metadata(dir).map_err(|_| WRITE)?;
        if meta.uid() != unsafe { libc::geteuid() } {
            return Err(WRITE.into());
        }
        if meta.mode() & 0o022 != 0 {
            fs::set_permissions(dir, fs::Permissions::from_mode(meta.mode() & 0o755))
                .map_err(|_| WRITE)?;
        }
    }
    let file = crate::file_lock::FileLock::require(
        &dir.join("agents.lock"),
        std::time::Duration::from_secs(10),
    )
    .map_err(|_| "Another window is changing the agents. Try again shortly.")?;
    Ok(AgentsLock {
        _thread: thread,
        _file: file,
    })
}

pub(super) fn read_private(
    path: &Path,
    limit: u64,
) -> Result<Option<(Vec<u8>, fs::Metadata)>, String> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return if fs::symlink_metadata(path).is_ok() {
                Err(READ.into())
            } else {
                Ok(None)
            };
        }
        Err(_) => return Err(READ.into()),
    };
    let metadata = file.metadata().map_err(|_| READ)?;
    #[cfg(windows)]
    if !super::windows::private(&file, true) {
        return Err(READ.into());
    }
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(READ.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.mode() & 0o077 != 0
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.nlink() != 1
        {
            return Err(READ.into());
        }
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| READ)?;
    if bytes.len() as u64 > limit {
        return Err(READ.into());
    }
    Ok(Some((bytes, metadata)))
}

pub(super) fn load(dir: &Path) -> Result<Vec<AddedAgent>, String> {
    let Some((bytes, _)) = read_private(&dir.join("agents.json"), LIMIT)? else {
        return Ok(Vec::new());
    };
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| READ)?;
    if value["version"].as_u64() != Some(1) {
        return Err(READ.into());
    }
    let list = value["agents"]
        .as_array()
        .filter(|a| a.len() <= MAX_AGENTS)
        .ok_or(READ)?;
    let mut ids = HashSet::new();
    list.iter()
        .map(|value| {
            let agent = read_agent(value).map_err(|_| READ)?;
            if !ids.insert(agent.id.clone()) {
                return Err(READ.into());
            }
            Ok(agent)
        })
        .collect()
}

pub(super) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or(WRITE)?;
    fs::create_dir_all(parent).map_err(|_| WRITE)?;
    let temp = parent.join(format!(".agents-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        #[cfg(not(windows))]
        let mut file = options.open(&temp).map_err(|_| WRITE)?;
        #[cfg(windows)]
        let mut file = super::windows::create_private(&temp).map_err(|_| WRITE)?;
        file.write_all(bytes).map_err(|_| WRITE)?;
        file.sync_all().map_err(|_| WRITE)?;
        drop(file);
        fs::rename(&temp, path).map_err(|_| WRITE)?;
        #[cfg(unix)]
        {
            let _ = fs::File::open(parent).and_then(|f| f.sync_all());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn write(dir: &Path, list: &[AddedAgent]) -> Result<(), String> {
    let bytes = serde_json::to_vec(&json!({"version":1,"agents":list})).map_err(|_| WRITE)?;
    if bytes.len() as u64 > LIMIT {
        return Err(WRITE.into());
    }
    atomic_write(&dir.join("agents.json"), &bytes)
}

pub(super) fn save(dir: &Path, agent: AddedAgent) -> Result<Vec<AddedAgent>, String> {
    let _lock = lock(dir)?;
    super::removed::cleanup(dir, &|p| fs::remove_dir_all(p))?;
    let mut list = load(dir)?;
    let root = dir.canonicalize().map_err(|_| WRITE)?.join("agents");
    let path = canonical_parent(crate::fs::expand_home(&agent.command));
    if path.starts_with(&root) && !path.exists() {
        return Err("This installed agent is no longer available. Install it again.".into());
    }
    if let Some(old) = list.iter_mut().find(|a| a.id == agent.id) {
        *old = agent;
    } else {
        if list.len() >= MAX_AGENTS {
            return Err("You can add up to 50 agents".into());
        }
        list.push(agent);
    }
    write(dir, &list)?;
    Ok(list)
}

pub(super) fn remove(dir: &Path, id: &str) -> Result<Vec<AddedAgent>, String> {
    remove_with(dir, id, super::resolve)
}

fn agent_paths(agent: &AddedAgent) -> impl Iterator<Item = &str> {
    std::iter::once(&agent.command)
        .chain(&agent.args)
        .chain(agent.vars.values())
        .flat_map(|value| {
            std::iter::once(value.as_str()).chain(value.split_once('=').map(|(_, v)| v))
        })
}

fn canonical_parent(path: std::path::PathBuf) -> std::path::PathBuf {
    for parent in path.ancestors() {
        if let Ok(root) = parent.canonicalize() {
            if let Ok(suffix) = path.strip_prefix(parent) {
                return if suffix.as_os_str().is_empty() {
                    root
                } else {
                    root.join(suffix)
                };
            }
        }
    }
    path
}

pub(super) fn references_path(agent: &AddedAgent, folder: &Path) -> bool {
    let root = folder.canonicalize().ok();
    agent_paths(agent).any(|value| {
        let path = crate::fs::expand_home(value);
        path.starts_with(folder)
            || root.as_ref().is_some_and(|root| {
                path.canonicalize()
                    .ok()
                    .is_some_and(|path| path.starts_with(root))
            })
    })
}

pub(super) fn remove_with(
    dir: &Path,
    id: &str,
    resolve: impl Fn(&str) -> Option<std::path::PathBuf>,
) -> Result<Vec<AddedAgent>, String> {
    remove_with_cleanup(dir, id, resolve, |p| fs::remove_dir_all(p))
}

pub(super) fn remove_with_cleanup(
    dir: &Path,
    id: &str,
    resolve: impl Fn(&str) -> Option<std::path::PathBuf>,
    delete: impl Fn(&Path) -> std::io::Result<()>,
) -> Result<Vec<AddedAgent>, String> {
    let _lock = lock(dir)?;
    super::removed::cleanup(dir, &delete)?;
    let mut list = load(dir)?;
    let mut staged = Vec::new();
    let removed = list.iter().find(|a| a.id == id).cloned();
    list.retain(|a| a.id != id);
    let mut sources = HashSet::new();
    if let Some(agent) = removed {
        if let Some(registry) = &agent.registry {
            sources.insert(registry.id.clone());
        }
        let paths = agent_paths(&agent)
            .map(crate::fs::expand_home)
            .chain(resolve(&agent.command));
        let root = dir.canonicalize().map_err(|_| WRITE)?.join("agents");
        for path in paths {
            let relative = canonical_parent(path)
                .strip_prefix(&root)
                .map(Path::to_owned);
            if let Ok(relative) = relative {
                if let Some(source) = relative
                    .components()
                    .next()
                    .and_then(|c| c.as_os_str().to_str())
                {
                    sources.insert(source.to_owned());
                }
            }
        }
    }
    for source in sources {
        if super::registry::folder_name(&source) {
            let folder = dir.join("agents").join(&source);
            let used = list.iter().any(|a| {
                a.registry.as_ref().is_some_and(|r| r.id == source)
                    || references_path(a, &folder)
                    || folder.canonicalize().ok().is_some_and(|p| {
                        resolve(&a.command)
                            .and_then(|c| c.canonicalize().ok())
                            .is_some_and(|c| c.starts_with(p))
                    })
            });
            if !used && folder.exists() && super::install::managed_folder(&folder, &source) {
                // Never follow a replaced agents directory when deleting an installation.
                let root = dir.canonicalize().map_err(|_| WRITE)?;
                let agents = dir.join("agents").canonicalize().map_err(|_| WRITE)?;
                if agents != root.join("agents")
                    || folder.symlink_metadata().map_err(|_| WRITE)?.is_symlink()
                {
                    return Err("Could not remove the installed agent's folder".into());
                }
                staged.push(super::removed::PendingRemoval::stage(&folder, &source, id)?);
            }
        }
    }
    write(dir, &list)?;
    for staged in staged {
        staged.commit();
    }
    let _ = super::removed::cleanup(dir, &delete);
    Ok(list)
}
