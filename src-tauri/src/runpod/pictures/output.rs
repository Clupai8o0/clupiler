//! A job keeps the canonical destination, never a filename from the pod.
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};

const OUTSIDE: &str = "Save pictures inside the chat folder and outside .git.";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const END: &[u8] = b"IEND\xaeB`\x82";

pub(super) struct Target {
    root: PathBuf,
    dir: PathBuf,
    name: String,
}

fn git(path: &Path) -> bool {
    path.components().any(|part| {
        part.as_os_str()
            .to_string_lossy()
            .trim_end_matches([' ', '.'])
            .eq_ignore_ascii_case(".git")
    })
}

fn checked(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let real = path.canonicalize().map_err(|e| e.to_string())?;
    if !real.starts_with(root) || git(&real) || !real.is_dir() {
        return Err(OUTSIDE.into());
    }
    Ok(real)
}

impl Target {
    pub fn new(root: &Path, folder: &str, name: &str) -> Result<Self, String> {
        if !root.is_absolute() || git(root) || !root.is_dir() {
            return Err("Choose an existing absolute chat folder outside .git.".into());
        }
        let root = root.canonicalize().map_err(|e| e.to_string())?;
        let path = Path::new(folder);
        if git(&root)
            || git(path)
            || folder.contains(['\\', ':', '\0'])
            || path
                .components()
                .any(|p| !matches!(p, Component::Normal(_) | Component::CurDir))
        {
            return Err(OUTSIDE.into());
        }
        // Check each ancestor before creating anything below it. create_dir_all
        // could otherwise make a directory on the far side of a symlink.
        let mut dir = root.clone();
        for part in path.components() {
            let next = dir.join(part);
            if let Err(error) = fs::symlink_metadata(&next) {
                if error.kind() != io::ErrorKind::NotFound {
                    return Err(error.to_string());
                }
                if let Err(error) = Directory::open(&dir).and_then(|d| d.mkdir(part.as_os_str())) {
                    if error.kind() != io::ErrorKind::AlreadyExists {
                        return Err(error.to_string());
                    }
                }
            }
            dir = checked(&root, &next)?;
        }
        let name: String = name
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            .take(60)
            .collect();
        let name = if name.trim_matches('.').is_empty() {
            "picture".into()
        } else {
            name
        };
        Ok(Self { root, dir, name })
    }

    pub fn save(&self, bytes: &[u8]) -> Result<PathBuf, String> {
        if !bytes.starts_with(PNG) || !bytes.ends_with(END) {
            return Err("ComfyUI did not return a whole PNG picture.".into());
        }
        if checked(&self.root, &self.dir)? != self.dir {
            return Err(OUTSIDE.into());
        }
        let dir = Directory::open(&self.dir).map_err(|e| e.to_string())?;
        let temp = format!(".clupiler-{}.tmp", uuid::Uuid::new_v4().simple());
        let mut file = dir.create_new(&temp).map_err(|e| e.to_string())?;
        let result = (|| {
            file.write_all(bytes).map_err(|e| e.to_string())?;
            file.sync_all().map_err(|e| e.to_string())?;
            drop(file);
            if checked(&self.root, &self.dir)? != self.dir || !dir.still_at(&self.dir) {
                return Err(OUTSIDE.into());
            }
            // Link publishes the whole file at once and fails if the name is taken.
            for n in 1.. {
                let name = format!("{}-{n}.png", self.name);
                match dir.link(&temp, &name) {
                    Ok(()) => return Ok(self.dir.join(name)),
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(e.to_string()),
                }
            }
            unreachable!()
        })();
        dir.remove(&temp);
        result
    }
}

// Pin the folder while writing. Replacing an ancestor with a symlink between
// the checks above cannot redirect the temporary file or the final link.
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd};

#[cfg(unix)]
pub(super) struct Directory(File);

#[cfg(unix)]
impl Directory {
    pub(super) fn open(path: &Path) -> io::Result<Self> {
        let mut dir = Self(File::open("/")?);
        for part in path.components() {
            if let Component::Normal(name) = part {
                dir = Self(dir.open_at(name, libc::O_RDONLY | libc::O_DIRECTORY)?);
            }
        }
        Ok(dir)
    }

    /// False when the open folder was moved away and another one took its path.
    pub(super) fn still_at(&self, path: &Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        let id = |m: fs::Metadata| (m.dev(), m.ino());
        match (self.0.metadata(), fs::symlink_metadata(path)) {
            (Ok(open), Ok(there)) => id(open) == id(there),
            _ => false,
        }
    }

    fn open_at(&self, name: &std::ffi::OsStr, flags: i32) -> io::Result<File> {
        let name = std::ffi::CString::new(name.as_encoded_bytes())?;
        // SAFETY: both arguments live through the call and the new fd is owned once.
        let fd = unsafe {
            libc::openat(
                self.0.as_raw_fd(),
                name.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_int,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    fn mkdir(&self, name: &std::ffi::OsStr) -> io::Result<()> {
        let name = std::ffi::CString::new(name.as_encoded_bytes())?;
        // SAFETY: a single path component relative to the open directory.
        if unsafe { libc::mkdirat(self.0.as_raw_fd(), name.as_ptr(), 0o700) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn create_new(&self, name: &str) -> io::Result<File> {
        self.open_at(name.as_ref(), libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)
    }

    fn link(&self, from: &str, to: &str) -> io::Result<()> {
        let fd = self.0.as_raw_fd();
        let from = std::ffi::CString::new(from)?;
        let to = std::ffi::CString::new(to)?;
        // SAFETY: both generated leaf names and the directory live through linkat.
        if unsafe { libc::linkat(fd, from.as_ptr(), fd, to.as_ptr(), 0) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn remove(&self, temp: &str) {
        if let Ok(name) = std::ffi::CString::new(temp) {
            // SAFETY: the temporary name is a leaf in the still open directory.
            unsafe {
                libc::unlinkat(self.0.as_raw_fd(), name.as_ptr(), 0);
            }
        }
    }
}

#[cfg(not(unix))]
struct Directory(PathBuf);

#[cfg(not(unix))]
impl Directory {
    fn open(path: &Path) -> io::Result<Self> {
        Ok(Self(path.to_owned()))
    }

    fn still_at(&self, _: &Path) -> bool {
        true
    }

    fn mkdir(&self, name: &std::ffi::OsStr) -> io::Result<()> {
        fs::create_dir(self.0.join(name))
    }

    fn create_new(&self, name: &str) -> io::Result<File> {
        File::create_new(self.0.join(name))
    }

    fn link(&self, from: &str, to: &str) -> io::Result<()> {
        fs::hard_link(self.0.join(from), self.0.join(to))
    }

    fn remove(&self, temp: &str) {
        let _ = fs::remove_file(self.0.join(temp));
    }
}
