//! Compare exactly the paths a rewind wrote, before saving an Undo backup.
use super::*;
use sha2::{Digest, Sha256};

// Hash working bytes, including the file kind and executable bit. A Git blob
// alone loses information when a clean or smudge filter changes the bytes.
pub(super) type Files = BTreeMap<String, Option<String>>;

fn fingerprint(mode: &str, mut input: impl std::io::Read) -> Result<String, String> {
    let mut hash = Sha256::new();
    hash.update(mode.as_bytes());
    std::io::copy(&mut input, &mut hash).map_err(|e| e.to_string())?;
    Ok(format!("{:x}", hash.finalize()))
}

pub(super) fn restored_files(plan: &[RestoreFile]) -> Result<Files, String> {
    plan.iter()
        .map(|file| {
            let state = match file.mode.as_deref() {
                Some(mode) => {
                    let source = std::fs::File::open(&file.source).map_err(|e| e.to_string())?;
                    Some(fingerprint(mode, source)?)
                }
                None => None,
            };
            Ok((file.relative.clone(), state))
        })
        .collect()
}

fn on_disk(root: &Path, files: &Files) -> Result<Files, String> {
    let paths = files.keys().map(String::as_str).collect();
    let mut current = Files::new();
    for relative in files.keys() {
        resolve_turn_path(relative)?;
        check_parents(root, relative, &paths)?;
        let path = root.join(relative);
        let state = match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let link = std::fs::read_link(&path).map_err(|e| e.to_string())?;
                Some(fingerprint("120000", link.as_os_str().as_encoded_bytes())?)
            }
            Ok(meta) if meta.is_file() => {
                let mode = if file_mode(&path).is_some_and(|mode| mode & 0o111 != 0) {
                    "100755"
                } else {
                    "100644"
                };
                let file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
                Some(fingerprint(mode, file)?)
            }
            // Git records leaves, including both sides of a file/directory swap.
            Ok(meta) if meta.is_dir() => None,
            Ok(_) => return Err("Cannot undo over a special filesystem entry.".into()),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
            {
                None
            }
            Err(e) => return Err(e.to_string()),
        };
        current.insert(relative.clone(), state);
    }
    Ok(current)
}

pub(super) struct Preview {
    stage: RestoreStage,
    current: Files,
}

impl Preview {
    pub(super) fn capture<'a>(&self, reference: &'a str) -> WorkspaceCapture<'a> {
        WorkspaceCapture::Undo {
            reference,
            paths: self.stage.0.join("paths"),
        }
    }

    pub(super) fn new(root: &Path, files: &Files) -> Result<Self, String> {
        let current = on_disk(root, files)?;
        let stage = RestoreStage::new()?;
        let mut paths = Vec::new();
        for (path, state) in &current {
            if state.is_some() {
                paths.extend_from_slice(path.as_bytes());
                paths.push(0);
            }
        }
        // A fresh, private index observes ignored, assume-unchanged and staged
        // paths alike. --info-only hashes them without saving their contents.
        let input = stage.0.join("paths");
        std::fs::write(&input, paths).map_err(|e| e.to_string())?;
        let mut command = git_command(root, &[]);
        #[cfg(unix)]
        command.args(["-c", "core.filemode=true"]);
        let result = checked_output(
            command
                .args(["update-index", "--add", "--info-only", "-z", "--stdin"])
                .env("GIT_INDEX_FILE", stage.0.join("preview"))
                .stdin(std::fs::File::open(input).map_err(|e| e.to_string())?),
        );
        if let Err(error) = result {
            // A folder can lose its repository after a rewind. Without HEAD
            // none of the newer paths can be treated as committed.
            if error.contains("not a git repository") {
                check_changes(files, &current, None)?;
            }
            return Err(error);
        }
        Ok(Self { stage, current })
    }

    /// Like tree_changes, but the live side is the private path-only index.
    pub(super) fn changes(
        &self,
        root: &Path,
        tree: &str,
        reverse: bool,
    ) -> Result<Vec<Change>, String> {
        if self.current.is_empty() {
            return Ok(Vec::new());
        }
        let mut command = git_command(
            root,
            &[
                "diff",
                "--cached",
                "--relative",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--no-abbrev",
                "--raw",
                "-z",
            ],
        );
        if reverse {
            command.arg("-R");
        }
        command
            .env("GIT_INDEX_FILE", self.stage.0.join("preview"))
            .args([tree, "--"]);
        // Avoid the OS command length limit for very large rewinds. In that
        // case read tree metadata once and still compare only our leaves.
        if self
            .current
            .keys()
            .map(|path| path.len() + 3)
            .sum::<usize>()
            < 12_000
        {
            command.args(self.current.keys());
        } else {
            command.arg(".");
        }
        let mut changes = parse_tree_changes(&checked_output(&mut command)?, false)?;
        changes.retain(|change| self.current.contains_key(&change.relative));
        Ok(changes)
    }

    pub(super) fn check(
        &self,
        root: &Path,
        files: &Files,
        head: Option<&str>,
    ) -> Result<(), String> {
        if self.current == *files {
            return Ok(());
        }
        let dirty = head
            .map(|head| self.changes(root, head, false))
            .transpose()?;
        check_changes(files, &self.current, dirty.as_deref())
    }

    pub(super) fn verify(&self, root: &Path, plan: &[RestoreFile]) -> Result<(), String> {
        // update-index may resolve a directory/file collision by removing
        // descendants. Never let such implicit deletions reach apply_plan.
        if plan
            .iter()
            .any(|file| !self.current.contains_key(&file.relative))
        {
            return Err("Cannot undo this rewind: another file would be replaced.".into());
        }
        if self.current != on_disk(root, &self.current)? {
            return Err("Cannot undo this rewind: files changed during Undo. Try again.".into());
        }
        Ok(())
    }

    /// Overlay just the saved leaves on today's snapshot. This also gives
    /// ignore checks and attribute filters the rules that will actually apply.
    pub(super) fn target(&self, root: &Path, current: &str, saved: &str) -> Result<String, String> {
        let repo = repository_root(root)?;
        let prefix = root.strip_prefix(&repo).map_err(|e| e.to_string())?;
        let index = self.stage.0.join("target");
        let allowed = self.current.keys().map(String::as_str).collect();
        let mut remove = Vec::new();
        let mut add = Vec::new();
        for change in tree_changes(root, current, saved, false)? {
            if !self.current.contains_key(&change.relative) {
                continue;
            }
            let path = path_to_js(&prefix.join(&change.relative));
            if let Some(blob) = change.after {
                let live = root.join(&change.relative);
                if std::fs::symlink_metadata(&live).is_ok_and(|meta| meta.is_dir()) {
                    check_directory(root, &live, &allowed)?;
                }
                add.extend_from_slice(format!("{} {}\t{path}\0", blob.mode, blob.oid).as_bytes());
            } else {
                remove.extend_from_slice(
                    format!("0 {}\t{path}\0", "0".repeat(current.len())).as_bytes(),
                );
            }
        }
        // Remove first so a file can turn into a directory and vice versa.
        remove.extend(add);
        let input = self.stage.0.join("overlay");
        std::fs::write(&input, remove).map_err(|e| e.to_string())?;
        checked_output(git_command(&repo, &["read-tree", current]).env("GIT_INDEX_FILE", &index))?;
        checked_output(
            git_command(&repo, &["update-index", "-z", "--index-info"])
                .env("GIT_INDEX_FILE", &index)
                .stdin(std::fs::File::open(input).map_err(|e| e.to_string())?),
        )?;
        let tree =
            checked_output(git_command(&repo, &["write-tree"]).env("GIT_INDEX_FILE", &index))?;
        Ok(String::from_utf8(tree)
            .map_err(|e| e.to_string())?
            .trim()
            .to_string())
    }
}

fn check_changes(files: &Files, current: &Files, dirty: Option<&[Change]>) -> Result<(), String> {
    let dirty = dirty.map(|changes| {
        changes
            .iter()
            .map(|change| &change.relative)
            .collect::<HashSet<_>>()
    });
    let blocked: Vec<_> = files
        .iter()
        .filter(|(path, state)| {
            current.get(*path) != Some(*state)
                && dirty.as_ref().is_none_or(|paths| paths.contains(*path))
        })
        .map(|(path, _)| path.as_str())
        .collect();
    if blocked.is_empty() {
        return Ok(());
    }
    let mut names = blocked[..blocked.len().min(3)].join(", ");
    if blocked.len() > 3 {
        names.push_str(&format!(" and {} more", blocked.len() - 3));
    }
    Err(format!("Cannot undo this rewind: files changed since it ({names}). Commit them first, then undo again."))
}
