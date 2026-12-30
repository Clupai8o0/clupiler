use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::registry::{self, RegistryAgent};

const DOWNLOAD_ERROR: &str = "Could not download this agent. Check your connection and try again.";
pub(super) const UNPACK_ERROR: &str = "This download could not be safely unpacked";
const CHECKSUM_ERROR: &str =
    "The download doesn't match the registry's checksum, so it was not installed.";
pub(super) const DOWNLOAD_LIMIT: u64 = 500 * 1024 * 1024;
pub(super) const EXPANDED_LIMIT: u64 = 2 * 1024 * 1024 * 1024;
const MANIFEST: &str = ".clupiler-install.json";
static INSTALLING: Mutex<()> = Mutex::new(());

#[derive(Serialize)]
pub struct InstalledAgent {
    command: String,
    args: Vec<String>,
    vars: BTreeMap<String, String>,
    version: String,
}

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(super) fn relative_path(value: &str) -> Result<PathBuf, String> {
    // Check both separators even on Unix; the same registry can be used on Windows.
    if value.is_empty()
        || value.len() > 4096
        || value.split(['/', '\\']).count() > 128
        || value.contains(':')
        || value.chars().any(char::is_control)
        || value.starts_with(['/', '\\'])
        || value.split(['/', '\\']).any(|p| p == "..")
    {
        return Err(UNPACK_ERROR.into());
    }
    let path = PathBuf::from(value.replace('\\', "/"));
    if path
        .components()
        .any(|p| !matches!(p, Component::Normal(_) | Component::CurDir))
        || !path.components().any(|p| matches!(p, Component::Normal(_)))
    {
        return Err(UNPACK_ERROR.into());
    }
    // "./goose" is "goose": the person reads this path before approving it.
    Ok(path
        .components()
        .filter(|p| matches!(p, Component::Normal(_)))
        .collect())
}

fn installed_command(folder: &Path, command: &str) -> Result<PathBuf, String> {
    super::archive::check_tree(folder)?;
    let root = folder.canonicalize().map_err(|_| UNPACK_ERROR)?;
    let path = root.join(relative_path(command)?);
    #[cfg(windows)]
    let path = crate::harness::existing_binary(path).ok_or(UNPACK_ERROR)?;
    let resolved = path.canonicalize().map_err(|_| UNPACK_ERROR)?;
    if !resolved.starts_with(&root) || !resolved.is_file() {
        return Err(UNPACK_ERROR.into());
    }
    #[cfg(windows)]
    let path = super::windows::native_path(path);
    Ok(path)
}

pub(super) fn install(dir: &Path, id: &str) -> Result<InstalledAgent, String> {
    let entry = registry::own_entry(dir, id)?;
    if !entry.installable {
        return Err(entry
            .reason
            .unwrap_or_else(|| "This agent can't be installed on this computer".into()));
    }
    let command = match entry.kind.as_str() {
        "npx" | "uvx" => {
            if super::resolve(&entry.kind).is_none() {
                return Err(if entry.kind == "npx" {
                    "This agent needs Node.js. Install it, then try again."
                } else {
                    "This agent needs uv. Install it, then try again."
                }
                .into());
            }
            let mut args = Vec::new();
            if entry.kind == "npx" {
                args.push("-y".into());
            }
            args.push(entry.package.clone().ok_or(UNPACK_ERROR)?);
            args.extend(entry.args);
            return Ok(InstalledAgent {
                command: entry.kind,
                args,
                vars: entry.vars,
                version: entry.version,
            });
        }
        "binary" => install_binary(dir, &entry, |url, file, checksum| {
            let deadline = Instant::now() + Duration::from_secs(600);
            let response = registry::request(url, Duration::from_secs(600), false)
                .map_err(|_| DOWNLOAD_ERROR)?;
            download(response.into_reader(), file, checksum, deadline)
        })?,
        _ => return Err(UNPACK_ERROR.into()),
    };
    Ok(InstalledAgent {
        command: command.to_string_lossy().into_owned(),
        args: entry.args,
        vars: entry.vars,
        version: entry.version,
    })
}

pub(super) fn download(
    mut reader: impl Read,
    file: &mut File,
    expected: &str,
    deadline: Instant,
) -> Result<(), String> {
    let mut hash = Sha256::new();
    let mut total = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        if Instant::now() >= deadline {
            return Err(DOWNLOAD_ERROR.into());
        }
        let count = reader.read(&mut buffer).map_err(|_| DOWNLOAD_ERROR)?;
        if count == 0 {
            break;
        }
        total += count as u64;
        if total > DOWNLOAD_LIMIT {
            return Err("This download is larger than 500 MB".into());
        }
        hash.update(&buffer[..count]);
        file.write_all(&buffer[..count])
            .map_err(|_| DOWNLOAD_ERROR)?;
    }
    if !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(expected) {
        return Err(CHECKSUM_ERROR.into());
    }
    file.sync_all().map_err(|_| DOWNLOAD_ERROR)?;
    Ok(())
}

fn directory(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !meta.is_symlink() => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(path).map_err(|_| UNPACK_ERROR.to_owned())
        }
        _ => Err(UNPACK_ERROR.to_owned()),
    }?;
    #[cfg(windows)]
    super::windows::secure_directory(path).map_err(|_| UNPACK_ERROR)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|_| UNPACK_ERROR)?;
    }
    Ok(())
}

pub(super) fn managed_folder(folder: &Path, id: &str) -> bool {
    let Ok(versions) = fs::read_dir(folder) else {
        return false;
    };
    let mut found = false;
    for version in versions {
        let Ok(version) = version else {
            return false;
        };
        if !version.file_type().is_ok_and(|t| t.is_dir()) {
            return false;
        }
        let name = version.file_name();
        let Some(name) = name.to_str() else {
            return false;
        };
        if !registry::folder_name(name) {
            return false;
        }
        let path = version.path().join(MANIFEST);
        let Some(value) = super::store::read_private(&path, 16384)
            .ok()
            .flatten()
            .and_then(|(v, _)| serde_json::from_slice::<Value>(&v).ok())
        else {
            return false;
        };
        if value["id"].as_str() != Some(id)
            || value["version"].as_str() != Some(name)
            || !value["checksum"]
                .as_str()
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
            || !value["program"]
                .as_str()
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
            || !value["archive"]
                .as_str()
                .is_some_and(|s| s.starts_with("https://"))
            || !value["command"]
                .as_str()
                .is_some_and(|s| relative_path(s).is_ok())
        {
            return false;
        }
        found = true;
    }
    found
}

fn check_registry_folder(folder: &Path, id: &str) -> Result<(), String> {
    let mut entries = fs::read_dir(folder).map_err(|_| UNPACK_ERROR)?;
    if entries
        .next()
        .transpose()
        .map_err(|_| UNPACK_ERROR)?
        .is_some()
        && !managed_folder(folder, id)
    {
        return Err(
            "This installation folder belongs to another agent or cannot be checked.".into(),
        );
    }
    Ok(())
}

fn fingerprint(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|_| UNPACK_ERROR)?;
    let mut hash = Sha256::new();
    let mut count = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let size = file.read(&mut buffer).map_err(|_| UNPACK_ERROR)?;
        if size == 0 {
            break;
        }
        count += size as u64;
        if count > EXPANDED_LIMIT {
            return Err(UNPACK_ERROR.into());
        }
        hash.update(&buffer[..size]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn installation(entry: &RegistryAgent, program: &Path) -> Result<Value, String> {
    Ok(
        json!({"id":entry.id,"version":entry.version,"archive":entry.archive,"checksum":entry.checksum,
        "command":entry.command,"program":fingerprint(program)?}),
    )
}

fn verified_installation(
    folder: &Path,
    entry: &RegistryAgent,
    command: &str,
) -> Result<PathBuf, String> {
    let program = installed_command(folder, command)?;
    let path = folder.join(MANIFEST);
    let (bytes, _) = super::store::read_private(&path, 16384)
        .map_err(|_| UNPACK_ERROR)?
        .ok_or(UNPACK_ERROR)?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| UNPACK_ERROR)?;
    if bytes.len() > 16384 || value != installation(entry, &program)? {
        return Err(
            "This installed copy no longer matches the list. Remove it, then install it again."
                .into(),
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755))
            .map_err(|_| UNPACK_ERROR)?;
    }
    Ok(program)
}

pub(super) fn install_binary(
    dir: &Path,
    entry: &RegistryAgent,
    fetch: impl FnOnce(&str, &mut File, &str) -> Result<(), String>,
) -> Result<PathBuf, String> {
    if !registry::folder_name(&entry.id) || !registry::folder_name(&entry.version) {
        return Err(UNPACK_ERROR.into());
    }
    let _installing = INSTALLING.lock().unwrap_or_else(|e| e.into_inner());
    let _file = crate::file_lock::FileLock::require(
        &dir.join("agents-install.lock"),
        Duration::from_secs(10),
    )
    .map_err(|_| "Another installation is running. Try again shortly.")?;
    let lock = super::store::lock(dir)?;
    super::store::load(dir)?;
    super::removed::cleanup(dir, &|p| fs::remove_dir_all(p))?;
    fs::create_dir_all(dir).map_err(|_| UNPACK_ERROR)?;
    let base = dir.canonicalize().map_err(|_| UNPACK_ERROR)?;
    let agents = base.join("agents");
    directory(&agents)?;
    let target = agents.join(&entry.id);
    directory(&target)?;
    check_registry_folder(&target, &entry.id)?;
    let destination = target.join(&entry.version);
    let command = entry.command.as_deref().ok_or(UNPACK_ERROR)?;
    if relative_path(command)?.file_name() == Some(std::ffi::OsStr::new(MANIFEST)) {
        return Err(UNPACK_ERROR.into());
    }
    if fs::symlink_metadata(&destination).is_ok() {
        if destination
            .symlink_metadata()
            .map_err(|_| UNPACK_ERROR)?
            .is_symlink()
        {
            return Err(UNPACK_ERROR.into());
        }
        return verified_installation(&destination, entry, command);
    }
    drop(lock);
    let scratch = Scratch(base.join(format!(".agent-install-{}", uuid::Uuid::new_v4())));
    directory(&scratch.0)?;
    let archive = scratch.0.join("download");
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&archive).map_err(|_| DOWNLOAD_ERROR)?;
    fetch(
        entry.archive.as_deref().ok_or(UNPACK_ERROR)?,
        &mut file,
        entry.checksum.as_deref().ok_or(UNPACK_ERROR)?,
    )?;
    drop(file);
    let tree = scratch.0.join("tree");
    directory(&tree)?;
    let url =
        url::Url::parse(entry.archive.as_deref().ok_or(UNPACK_ERROR)?).map_err(|_| UNPACK_ERROR)?;
    super::archive::unpack(&archive, url.path(), &tree, command)?;
    let program = installed_command(&tree, command)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755))
            .map_err(|_| UNPACK_ERROR)?;
    }
    super::store::atomic_write(
        &tree.join(MANIFEST),
        &serde_json::to_vec(&installation(entry, &program)?).map_err(|_| UNPACK_ERROR)?,
    )?;
    let _lock = super::store::lock(dir)?;
    super::store::load(dir)?;
    super::removed::cleanup(dir, &|p| fs::remove_dir_all(p))?;
    directory(&agents)?;
    directory(&target)?;
    check_registry_folder(&target, &entry.id)?;
    if destination.exists() {
        return verified_installation(&destination, entry, command);
    }
    fs::rename(&tree, &destination).map_err(|_| UNPACK_ERROR)?;
    match verified_installation(&destination, entry, command) {
        Ok(path) => Ok(path),
        Err(error) => {
            let _ = fs::remove_dir_all(&destination);
            Err(error)
        }
    }
}
