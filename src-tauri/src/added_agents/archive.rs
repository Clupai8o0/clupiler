use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use super::install::{relative_path, DOWNLOAD_LIMIT, EXPANDED_LIMIT, UNPACK_ERROR};
use super::links::{checked_link, unpack_links};
use flate2::read::GzDecoder;

pub(super) fn unpack(archive: &Path, name: &str, tree: &Path, command: &str) -> Result<(), String> {
    let mut prefix = [0u8; 4];
    let read = File::open(archive)
        .and_then(|mut f| f.read(&mut prefix))
        .map_err(|_| UNPACK_ERROR)?;
    let prefix = &prefix[..read];
    let name = name.to_ascii_lowercase();
    if prefix.starts_with(&[0x1f, 0x8b]) || name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        unpack_tar(
            GzDecoder::new(File::open(archive).map_err(|_| UNPACK_ERROR)?),
            tree,
        )?;
    } else if prefix.starts_with(b"BZh") || name.ends_with(".tar.bz2") {
        unpack_bzip(archive, tree)?;
    } else if prefix.starts_with(b"PK") || name.ends_with(".zip") {
        unpack_system(archive, tree)?;
    } else {
        let path = tree.join(relative_path(command)?);
        fs::create_dir_all(path.parent().ok_or(UNPACK_ERROR)?).map_err(|_| UNPACK_ERROR)?;
        fs::copy(archive, path).map_err(|_| UNPACK_ERROR)?;
    }
    check_tree(tree)
}

fn unpack_bzip(archive: &Path, tree: &Path) -> Result<(), String> {
    struct Decoded(PathBuf);
    impl Drop for Decoded {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    let decoded = Decoded(
        tree.parent()
            .ok_or(UNPACK_ERROR)?
            .join(format!(".decoded-{}", uuid::Uuid::new_v4())),
    );
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(&decoded.0).map_err(|_| UNPACK_ERROR)?;
    #[cfg(any(target_os = "macos", windows))]
    let command = {
        let mut cmd = tar_command();
        cmd.args(["-cf", "-"])
            .arg(format!("@{}", archive.to_string_lossy()));
        cmd
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    let command = {
        let mut cmd = Command::new("bzip2");
        cmd.arg("-dc").arg(archive);
        cmd
    };
    let (file, _) = run_tool(command, EXPANDED_LIMIT, file)?;
    drop(file);
    unpack_tar(File::open(&decoded.0).map_err(|_| UNPACK_ERROR)?, tree)
}

pub(super) fn unpack_tar(reader: impl Read, tree: &Path) -> Result<(), String> {
    let temp = tree
        .parent()
        .ok_or(UNPACK_ERROR)?
        .join(format!(".tar-check-{}", uuid::Uuid::new_v4()));
    struct TarFile(PathBuf);
    impl Drop for TarFile {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    let temp = TarFile(temp);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp.0).map_err(|_| UNPACK_ERROR)?;
    let count =
        std::io::copy(&mut reader.take(EXPANDED_LIMIT + 1), &mut file).map_err(|_| UNPACK_ERROR)?;
    if count > EXPANDED_LIMIT {
        return Err(UNPACK_ERROR.into());
    }
    drop(file);
    let mut raw = tar::Archive::new(File::open(&temp.0).map_err(|_| UNPACK_ERROR)?);
    for (count, entry) in raw
        .entries()
        .map_err(|_| UNPACK_ERROR)?
        .raw(true)
        .enumerate()
    {
        if count >= 40000 {
            return Err(UNPACK_ERROR.into());
        }
        let mut entry = entry.map_err(|_| UNPACK_ERROR)?;
        let kind = entry.header().entry_type();
        if kind.is_gnu_sparse() {
            return Err(UNPACK_ERROR.into());
        }
        if kind.is_gnu_longname()
            || kind.is_gnu_longlink()
            || kind.is_pax_local_extensions()
            || kind.is_pax_global_extensions()
        {
            if entry.size() > 64 * 1024 {
                return Err(UNPACK_ERROR.into());
            }
            if kind.is_pax_local_extensions() || kind.is_pax_global_extensions() {
                if let Some(fields) = entry.pax_extensions().map_err(|_| UNPACK_ERROR)? {
                    for field in fields {
                        let field = field.map_err(|_| UNPACK_ERROR)?;
                        if field.key_bytes() == b"size"
                            || field.key_bytes().starts_with(b"GNU.sparse")
                        {
                            return Err(UNPACK_ERROR.into());
                        }
                    }
                }
            }
        }
    }
    let mut archive = tar::Archive::new(File::open(&temp.0).map_err(|_| UNPACK_ERROR)?);
    let mut size = 0u64;
    let mut links = Vec::new();
    for (count, entry) in archive.entries().map_err(|_| UNPACK_ERROR)?.enumerate() {
        if count >= 20000 {
            return Err(UNPACK_ERROR.into());
        }
        let mut entry = entry.map_err(|_| UNPACK_ERROR)?;
        let path = entry
            .path()
            .map_err(|_| UNPACK_ERROR)?
            .to_string_lossy()
            .into_owned();
        if path == "." || path == "./" {
            continue;
        }
        let path = relative_path(&path)?;
        let kind = entry.header().entry_type();
        if kind.is_symlink() || kind.is_hard_link() {
            let link = entry
                .link_name()
                .map_err(|_| UNPACK_ERROR)?
                .ok_or(UNPACK_ERROR)?
                .to_string_lossy()
                .into_owned();
            // Delaying all links prevents a later entry from writing through one.
            let target = checked_link(&path, &link, kind.is_symlink())?;
            links.push((path, target, kind.is_symlink()));
            continue;
        }
        if !kind.is_file() && !kind.is_dir() {
            return Err(UNPACK_ERROR.into());
        }
        size = size.checked_add(entry.size()).ok_or(UNPACK_ERROR)?;
        if size > EXPANDED_LIMIT {
            return Err(UNPACK_ERROR.into());
        }
        entry.set_mask(0o7022);
        if !entry.unpack_in(tree).map_err(|_| UNPACK_ERROR)? {
            return Err(UNPACK_ERROR.into());
        }
    }
    unpack_links(tree, links, size)
}

fn tar_command() -> Command {
    #[cfg(target_os = "macos")]
    let name = "/usr/bin/tar";
    #[cfg(windows)]
    let name = "tar.exe";
    #[cfg(not(any(target_os = "macos", windows)))]
    let name = "tar";
    Command::new(name)
}

// External tools only stream one vetted file to stdout. They never choose a disk path.
fn capture(command: Command, limit: u64) -> Result<Vec<u8>, String> {
    run_tool(command, limit, Vec::new()).map(|(bytes, _)| bytes)
}

fn run_tool<W: Write + Send + 'static>(
    mut command: Command,
    limit: u64,
    mut output: W,
) -> Result<(W, u64), String> {
    for name in [
        "TAR_OPTIONS",
        "UNZIP",
        "UNZIPOPT",
        "ZIPINFO",
        "ZIPINFOOPT",
        "BZIP",
        "BZIP2",
        "GZIP",
    ] {
        command.env_remove(name);
    }
    crate::hide_window_console(&mut command);
    crate::background_work::configure_child(&mut command);
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| UNPACK_ERROR)?;
    let mut stdout = child.stdout.take().ok_or(UNPACK_ERROR)?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let result = (|| {
            let mut count = 0u64;
            let mut buffer = [0u8; 64 * 1024];
            loop {
                let read = stdout.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                count += read as u64;
                if count > limit {
                    return Err(std::io::Error::other(UNPACK_ERROR));
                }
                output.write_all(&buffer[..read])?;
            }
            Ok((output, count))
        })();
        let _ = tx.send(result);
    });
    let deadline = Instant::now() + Duration::from_secs(120);
    let result = rx.recv_timeout(Duration::from_secs(120));
    if !matches!(&result, Ok(Ok(_))) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(UNPACK_ERROR.into());
    }
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                return result.unwrap().map_err(|_| UNPACK_ERROR.into())
            }
            Ok(Some(_)) | Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(UNPACK_ERROR.into());
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(UNPACK_ERROR.into());
            }
        }
    }
}

fn unpack_system(archive: &Path, tree: &Path) -> Result<(), String> {
    let mut list = tar_command();
    list.arg("-tf").arg(archive);
    let (names, unzip) = match capture(list, 4 * 1024 * 1024) {
        Ok(bytes) => (bytes, false),
        Err(_) => {
            let mut list = Command::new("unzip");
            list.arg("-Z1").arg(archive);
            (capture(list, 4 * 1024 * 1024)?, true)
        }
    };
    let mut detail = if unzip {
        Command::new("unzip")
    } else {
        tar_command()
    };
    if unzip {
        detail.args(["-Z", "-l"]).arg(archive);
    } else {
        detail.arg("-tvf").arg(archive);
    }
    let metadata =
        String::from_utf8(capture(detail, 8 * 1024 * 1024)?).map_err(|_| UNPACK_ERROR)?;
    // Read file types before starting any external extraction.
    let modes: Vec<_> = metadata
        .lines()
        .filter_map(|line| {
            let field = line.split_whitespace().next()?;
            entry_mode(field, unzip).map(|(kind, mode)| (kind, mode, line))
        })
        .collect();
    let names = String::from_utf8(names).map_err(|_| UNPACK_ERROR)?;
    let names: Vec<_> = names.lines().collect();
    if names.len() > 20000
        || modes.len() != names.len()
        || modes
            .iter()
            .any(|(c, _, _)| ![b'-', b'd', b'l', b'?'].contains(c))
    {
        return Err(UNPACK_ERROR.into());
    }
    let mut size = 0u64;
    let mut links = Vec::new();
    for (name, (kind, mode, detail)) in names.into_iter().zip(modes) {
        let kind = if kind == b'?' {
            if name.ends_with('/') {
                b'd'
            } else {
                b'-'
            }
        } else {
            kind
        };
        if name == "." || name == "./" {
            continue;
        }
        let relative = relative_path(name)?;
        // unzip treats these as patterns; refuse instead of extracting a different member.
        if name.starts_with('-')
            || name.contains(['*', '?', '[', ']'])
            || (unzip && name.contains('\\'))
        {
            return Err(UNPACK_ERROR.into());
        }
        let path = tree.join(relative);
        if kind == b'l' {
            let target = if unzip {
                let mut read = Command::new("unzip");
                read.arg("-p").arg(archive).arg(name);
                String::from_utf8(capture(read, 4096)?).map_err(|_| UNPACK_ERROR)?
            } else {
                detail
                    .split_once(&format!("{name} -> "))
                    .map(|(_, target)| target.to_owned())
                    .ok_or(UNPACK_ERROR)?
            };
            let relative = relative_path(name)?;
            let target = checked_link(&relative, &target, true)?;
            links.push((relative, target, true));
            continue;
        }
        if detail.contains(" link to ") || detail.contains(" link to:") {
            return Err(UNPACK_ERROR.into());
        }
        if kind == b'd' {
            fs::create_dir_all(path).map_err(|_| UNPACK_ERROR)?;
            continue;
        }
        fs::create_dir_all(path.parent().ok_or(UNPACK_ERROR)?).map_err(|_| UNPACK_ERROR)?;
        let mut extract = if unzip {
            Command::new("unzip")
        } else {
            tar_command()
        };
        if unzip {
            extract.arg("-p").arg(archive).arg(name);
        } else {
            extract.arg("-xOf").arg(archive).arg("--").arg(name);
        }
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(path)
            .map_err(|_| UNPACK_ERROR)?;
        let (file, count) = run_tool(extract, DOWNLOAD_LIMIT.min(EXPANDED_LIMIT - size), file)?;
        size += count;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600 | mode))
                .map_err(|_| UNPACK_ERROR)?;
        }
        #[cfg(not(unix))]
        let _ = (file, mode);
    }
    unpack_links(tree, links, size)
}

pub(super) fn entry_mode(field: &str, unzip: bool) -> Option<(u8, u32)> {
    let bytes = field.as_bytes();
    if bytes.len() >= 10 && bytes[1..10].iter().all(|c| b"rwxstST-".contains(c)) {
        if bytes[0] == b'?' && !unzip {
            return None;
        }
        return Some((
            bytes[0],
            [3, 6, 9].into_iter().fold(0, |mode, i| {
                (mode << 3) | if b"xst".contains(&bytes[i]) { 5 } else { 4 }
            }),
        ));
    }
    if unzip
        && bytes.len() == 7
        && b"d-?".contains(&bytes[0])
        && bytes[1..].iter().all(|c| b"rwxahs-".contains(c))
    {
        return Some((bytes[0], 0o444));
    }
    None
}

pub(super) fn check_tree(tree: &Path) -> Result<(), String> {
    let root = tree.canonicalize().map_err(|_| UNPACK_ERROR)?;
    let mut folders = vec![root.clone()];
    let mut count = 0usize;
    while let Some(dir) = folders.pop() {
        for item in fs::read_dir(dir).map_err(|_| UNPACK_ERROR)? {
            count += 1;
            if count > 20000 {
                return Err(UNPACK_ERROR.into());
            }
            let path = item.map_err(|_| UNPACK_ERROR)?.path();
            let real = path.canonicalize().map_err(|_| UNPACK_ERROR)?;
            if !real.starts_with(&root) {
                return Err(UNPACK_ERROR.into());
            }
            let meta = fs::symlink_metadata(&path).map_err(|_| UNPACK_ERROR)?;
            if meta.is_dir() {
                folders.push(path);
            } else if !meta.is_file() && !meta.is_symlink() {
                return Err(UNPACK_ERROR.into());
            }
        }
    }
    Ok(())
}
