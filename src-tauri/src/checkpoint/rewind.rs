//! Whole-workspace rewind with durable, reversible undo points.
use super::history::*;
use super::turn::resolve_turn_path;
use super::*;

mod attributes;
use attributes::RestoreAttributes;
mod recovery;
use recovery::{apply_restore, prepare_restore};
mod scoped;
mod shared;
use shared::{Boundary, Current};

const KEEP_POINTS: usize = 5;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RewindResult {
    pub undo_id: String,
    pub files: Vec<String>,
    pub head_moved: bool,
}

/// One rewind the chat can still undo.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RewindEntry {
    pub undo_id: String,
    /// The turn the code was rewound to.
    pub turn_id: String,
    pub created_at: u64,
    /// Number of files changed by the original rewind.
    pub files: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UndoPoint {
    cwd: String,
    repo: String,
    head: Option<String>,
    snapshot: String,
    #[serde(default)]
    created_at: Option<u64>,
    #[serde(default)]
    head_moved: bool,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    index_tree: Option<String>,
    /// Only a rewind has a turn. Undo's own backup can be used by id.
    #[serde(default)]
    turn_id: Option<String>,
    /// None is the old, whole-snapshot format. An empty map is a real no-op.
    #[serde(default)]
    restored: Option<scoped::Files>,
    #[serde(default)]
    head_after: Option<String>,
    #[serde(default)]
    index_after: Option<String>,
}

impl UndoPoint {
    fn can_move_head(&self, root: &Path, branch: &str, tip: Option<&str>, index: &str) -> bool {
        if self.branch.as_deref() != Some(branch) {
            return false;
        }
        if self.restored.is_none() {
            return true;
        }
        // write-tree omits intent-to-add entries. A mixed reset would
        // discard them even though the staged tree still looks identical.
        self.head_after.as_deref() == tip
            && self.index_after.as_deref() == Some(index)
            && index_matches(root, index)
    }

    fn persist(&self, root: &Path, reference: &str, path: &Path) -> Result<(), String> {
        // A staged-only blob may be absent from HEAD and the workspace snapshot.
        // Pin its tree too, so garbage collection cannot discard Undo's index.
        let index = self.index_tree.as_deref().ok_or("Missing Undo index.")?;
        run_git(root, &["update-ref", &format!("{reference}-index"), index])?;
        write_json(path, self)
    }
}

struct GitRestore<'a> {
    branch: Option<String>,
    index_before: String,
    move_to: Option<&'a str>,
    restore_index: Option<&'a str>,
}

impl<'a> GitRestore<'a> {
    fn plan(
        root: &Path,
        tip: Option<&str>,
        head: Option<&'a str>,
        saved: Option<&'a UndoPoint>,
        shared: bool,
    ) -> Result<Self, String> {
        // write-tree can refresh the real index. Wait until the guards pass.
        let index_before = staged_tree(root)?;
        let branch = current_branch(root);
        let move_to = head.filter(|_| {
            !shared
                && head != tip
                && branch.as_deref().is_some_and(|name| {
                    name.starts_with("mc/")
                        && saved
                            .is_none_or(|point| point.can_move_head(root, name, tip, &index_before))
                })
        });
        // A mixed reset is the only operation that changes the index on a
        // new rewind. Legacy points restored it independently.
        let restore_index = saved
            .filter(|point| !shared && (move_to.is_some() || point.restored.is_none()))
            .and_then(|point| point.index_tree.as_deref());
        Ok(Self {
            branch,
            index_before,
            move_to,
            restore_index,
        })
    }

    fn index_after(&self, root: &Path) -> Result<String, String> {
        if let Some(tree) = self.restore_index {
            return Ok(tree.to_string());
        }
        let Some(head) = self.move_to else {
            return Ok(self.index_before.clone());
        };
        let tree = run_git(root, &["rev-parse", &format!("{head}^{{tree}}")])?;
        Ok(String::from_utf8(tree)
            .map_err(|e| e.to_string())?
            .trim()
            .to_string())
    }
}

struct RestoreFile {
    relative: String,
    snapshotted: bool,
    mode: Option<String>,
    source: PathBuf,
    permissions: Option<u32>,
    parent_modes: Vec<(PathBuf, u32)>,
}

#[cfg(test)]
thread_local! {
    /// Lets a test make the rollback after a failed restore fail as well.
    pub(super) static FAIL_ROLLBACK: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
}

struct RestoreStage(PathBuf);

impl RestoreStage {
    fn new() -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("monocode-rewind-{}", uuid::Uuid::new_v4()));
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path).map_err(|e| e.to_string())?;
        Ok(Self(path))
    }
}

impl Drop for RestoreStage {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl CheckpointStore {
    pub(super) fn rewind(
        &self,
        session_id: &str,
        cwd: &str,
        turn_id: &str,
        move_head: bool,
    ) -> Result<RewindResult, String> {
        let saved = self.saved_turn(session_id, turn_id)?;
        let root = self.rewind_root(session_id, cwd, &saved.cwd)?;
        let before = self.turn_baseline(session_id, &saved.turn)?;
        if saved.turn.error.is_some() || before.is_none() {
            return Err("This turn does not have a usable before snapshot to rewind to.".into());
        }
        self.restore_with_undo(
            session_id,
            &root,
            before.as_deref().unwrap(),
            saved.turn.head.as_deref().filter(|_| move_head),
            None,
            Boundary::Turn(&saved.turn),
        )
    }

    /// The rewinds of this chat in this folder that can still be undone,
    /// newest first.
    pub(super) fn rewind_list(
        &self,
        session_id: &str,
        cwd: &str,
    ) -> Result<Vec<RewindEntry>, String> {
        validate_id(session_id, "session")?;
        let Some(root) = project_root(cwd)
            .ok()
            .and_then(|path| std::fs::canonicalize(path).ok())
        else {
            return Ok(Vec::new());
        };
        let cwd = path_to_js(&root);
        Ok(self
            .rewind_points(session_id)?
            .into_iter()
            .filter(|(_, point)| point.cwd == cwd)
            .filter_map(|(undo_id, point)| {
                let turn_id = point.turn_id?;
                validate_id(&turn_id, "turn").ok()?;
                Some(RewindEntry {
                    undo_id,
                    turn_id,
                    created_at: point.created_at?,
                    files: point.restored?.len(),
                })
            })
            .take(KEEP_POINTS)
            .collect())
    }

    fn rewind_points(&self, session_id: &str) -> Result<Vec<(String, UndoPoint)>, String> {
        let dir = self.session_dir(session_id).join("rewinds");
        let entries = match std::fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.to_string()),
        };
        let mut points: Vec<_> = entries
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                let id = path.file_name()?.to_str()?.strip_suffix(".json")?;
                validate_id(id, "undo").ok()?;
                let point: UndoPoint = read_json(&path).ok()?;
                point.restored.as_ref()?;
                Some((id.to_owned(), point))
            })
            .collect();
        points.sort_by(|a, b| (b.1.created_at, &b.0).cmp(&(a.1.created_at, &a.0)));
        Ok(points)
    }

    fn prune_rewinds(&self, session_id: &str) {
        let Ok(points) = self.rewind_points(session_id) else {
            return;
        };
        let dir = self.session_dir(session_id).join("rewinds");
        let (mut rewinds, mut backups) = (0, 0);
        for (id, point) in points {
            let count = if point.turn_id.is_some() {
                &mut rewinds
            } else {
                &mut backups
            };
            *count += 1;
            if *count > KEEP_POINTS {
                // Forget the point first. A listed point whose refs are gone
                // could name a snapshot Git has already dropped; refs left
                // behind only cost space until the chat is deleted.
                if std::fs::remove_file(dir.join(format!("{id}.json"))).is_ok() {
                    let reference = format!("refs/monocode/rewinds/{session_id}/{id}");
                    let _ = delete_refs(Path::new(&point.repo), &reference);
                }
            }
        }
    }

    pub(super) fn rewind_undo(
        &self,
        session_id: &str,
        cwd: &str,
        undo_id: &str,
    ) -> Result<RewindResult, String> {
        validate_id(session_id, "session")?;
        validate_id(undo_id, "undo")?;
        let path = self
            .session_dir(session_id)
            .join("rewinds")
            .join(format!("{undo_id}.json"));
        let saved: UndoPoint = read_json(&path)?;
        if saved.restored.is_none()
            && (saved.turn_id.is_some()
                || saved.index_after.is_some()
                || saved.head_after.is_some())
        {
            return Err("Missing the paths of this rewind.".into());
        }
        let root = self.rewind_root(session_id, cwd, &saved.cwd)?;
        let since = match saved.created_at {
            Some(time) => time,
            None => shared::modified_ms(&path)?,
        };
        self.restore_with_undo(
            session_id,
            &root,
            &saved.snapshot,
            saved.head.as_deref().filter(|_| saved.head_moved),
            Some((undo_id, &saved)),
            Boundary::Undo(since),
        )
    }

    fn rewind_root(&self, session_id: &str, cwd: &str, saved: &str) -> Result<PathBuf, String> {
        let root = std::fs::canonicalize(project_root(cwd)?).map_err(|e| e.to_string())?;
        if path_to_js(&root) != saved {
            return Err("The project folder does not match the saved turn's folder.".into());
        }
        if read_review(&self.session_dir(session_id))?.is_some_and(|review| review.active.is_some())
        {
            return Err("Cannot rewind while this chat has an active turn.".into());
        }
        let repo = match repository_root(&root) {
            Ok(repo) => repo,
            Err(error) if error.contains("not a git repository") => root.clone(),
            Err(error) => return Err(error),
        };
        if !self.active_turns(&repo, session_id)?.is_empty() {
            return Err(
                "Cannot rewind while another chat has an active turn in this repository.".into(),
            );
        }
        Ok(root)
    }

    fn restore_with_undo(
        &self,
        session_id: &str,
        root: &Path,
        target: &str,
        head: Option<&str>,
        undo: Option<(&str, &UndoPoint)>,
        boundary: Boundary<'_>,
    ) -> Result<RewindResult, String> {
        let saved = undo.map(|(_, point)| point);
        // Check only the affected files before paying for a workspace capture.
        // Shared-folder refusals must retain their chat ids and take precedence.
        let preview = if let Some(files) = saved.and_then(|point| point.restored.as_ref()) {
            let preview = scoped::Preview::new(root, files)?;
            let tip = current_tip(root);
            let shared = self.check_shared_rewind(
                session_id,
                root,
                boundary,
                Current::Paths(&preview),
                target,
                tip.as_deref(),
            )?;
            preview.check(root, files, tip.as_deref())?;
            Some((preview, tip, shared))
        } else {
            None
        };
        let mut rollback = recovery::Rollback::new(root)?;
        let undo_id = uuid::Uuid::new_v4().to_string();
        let reference = format!("refs/monocode/rewinds/{session_id}/{undo_id}");
        let dir = self.session_dir(session_id).join("rewinds");
        let path = dir.join(format!("{undo_id}.json"));
        let capture = match &preview {
            Some((preview, _, _)) => preview.capture(&reference),
            None => WorkspaceCapture::Checkpoint(&reference),
        };
        let (snapshot, (mut point, _stage, plan, restore_index)) =
            capture_workspace_checked(root, capture, |current, tip| {
                let (shared, target) = if let Some((preview, expected, shared)) = &preview {
                    if tip != expected.as_deref() {
                        return Err("The branch changed during Undo. Try again.".into());
                    }
                    (*shared, preview.target(root, current, target)?)
                } else {
                    (
                        self.check_shared_rewind(
                            session_id,
                            root,
                            boundary,
                            Current::Tree(current),
                            target,
                            tip,
                        )?,
                        target.to_string(),
                    )
                };
                let git = GitRestore::plan(root, tip, head, saved, shared)?;
                let head_moved = git.move_to.is_some();
                let head_after = git.move_to.or(tip);
                let index_after = git.index_after(root)?;
                let (stage, plan) =
                    prepare_restore(root, &target, head_after, current, head_moved)?;
                let restored = scoped::restored_files(&plan)?;
                rollback.prepare_files(root, &plan)?;
                if let Some((preview, _, _)) = &preview {
                    preview.verify(root, &plan)?;
                    // Materializing the restore can be slow. Recheck before
                    // publishing a backup that would authorize a mixed reset.
                    if head_moved
                        && (current_tip(root).as_deref() != tip
                            || current_branch(root) != git.branch
                            || !index_matches(root, &git.index_before))
                    {
                        return Err(
                            "The branch or staged files changed during Undo. Try again.".into()
                        );
                    }
                }
                let point = UndoPoint {
                    cwd: path_to_js(root),
                    repo: path_to_js(&repository_root(root)?),
                    head: tip.map(str::to_owned),
                    snapshot: current.to_string(),
                    created_at: Some(unix_ms()?),
                    head_moved,
                    branch: git.branch,
                    index_tree: Some(git.index_before),
                    turn_id: match boundary {
                        Boundary::Turn(turn) => Some(turn.id.clone()),
                        _ => None,
                    },
                    restored: Some(restored),
                    head_after: head_after.map(str::to_owned),
                    index_after: Some(index_after),
                };
                Ok((point, stage, plan, git.restore_index))
            })?;
        // Replace the private tree id with the commit that also pins its HEAD.
        point.snapshot = snapshot;
        if let Err(error) = point.persist(root, &reference, &path) {
            let _ = delete_refs(root, &reference);
            let _ = std::fs::remove_file(&path);
            let _ = std::fs::remove_file(path.with_extension("json.tmp"));
            return Err(error);
        }
        let mut touched = HashSet::new();
        let result = apply_restore(
            root,
            &plan,
            head.filter(|_| point.head_moved),
            restore_index,
            &mut touched,
        )
        .and_then(|_| {
            // Consuming the id is part of Undo. Never report success with a
            // second usable copy of the same rewind.
            if let Some((id, _)) = undo {
                std::fs::remove_file(dir.join(format!("{id}.json"))).map_err(|e| e.to_string())?;
            }
            Ok(())
        });
        if let Err(error) = result {
            return Err(match rollback.restore(root, &point, &touched) {
                Ok(()) => {
                    let _ = std::fs::remove_file(&path);
                    let _ = delete_refs(root, &reference);
                    format!("Could not rewind: {error}. Nothing was changed.")
                }
                Err(undo_error) => {
                    // The folder is now between two states, so the paths this
                    // point expected to write no longer describe it. Keep it
                    // as a plain point that restores the whole snapshot.
                    point.turn_id = None;
                    point.restored = None;
                    point.head_after = None;
                    point.index_after = None;
                    let _ = write_json(&path, &point);
                    format!(
                        "Could not rewind: {error}. Undo also failed ({undo_error}); the previous state is saved as undo point {undo_id}."
                    )
                }
            });
        }
        if let Some((id, _)) = undo {
            let _ = delete_refs(root, &format!("refs/monocode/rewinds/{session_id}/{id}"));
        }
        self.prune_rewinds(session_id);
        Ok(RewindResult {
            undo_id,
            files: plan.into_iter().map(|file| file.relative).collect(),
            head_moved: point.head_moved,
        })
    }

    pub(super) fn forget_rewinds(&self, session_id: &str) -> Result<(), String> {
        validate_id(session_id, "session")?;
        let dir = self.session_dir(session_id).join("rewinds");
        let mut repos = BTreeSet::new();
        if let Some(review) = read_review(&self.session_dir(session_id))? {
            repos.insert(review.repo);
        }
        if dir.exists() {
            for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
                let path = entry.map_err(|e| e.to_string())?.path();
                if path.extension().is_some_and(|ext| ext == "json") {
                    let saved: UndoPoint = read_json(&path)?;
                    repos.insert(saved.repo);
                }
            }
        }
        let prefix = format!("refs/monocode/rewinds/{session_id}/");
        for repo in repos {
            if !Path::new(&repo).is_dir() {
                continue;
            }
            let refs = run_git(
                Path::new(&repo),
                &["for-each-ref", "--format=%(refname)", &prefix],
            )?;
            for reference in String::from_utf8_lossy(&refs)
                .lines()
                .filter(|reference| reference.starts_with(&prefix))
            {
                run_git(Path::new(&repo), &["update-ref", "-d", reference])?;
            }
        }
        if dir.exists() {
            std::fs::remove_dir_all(dir).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

fn delete_refs(root: &Path, reference: &str) -> Result<(), String> {
    run_git(root, &["update-ref", "-d", reference])?;
    run_git(root, &["update-ref", "-d", &format!("{reference}-index")])?;
    Ok(())
}

fn repository_root(root: &Path) -> Result<PathBuf, String> {
    let path = String::from_utf8(run_git(root, &["rev-parse", "--show-toplevel"])?)
        .map_err(|e| e.to_string())?;
    std::fs::canonicalize(path.trim_end_matches(['\r', '\n'])).map_err(|e| e.to_string())
}

fn current_branch(root: &Path) -> Option<String> {
    run_git(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string())
}

fn current_tip(root: &Path) -> Option<String> {
    run_git(root, &["rev-parse", "--verify", "HEAD"])
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string())
}

fn index_matches(root: &Path, tree: &str) -> bool {
    run_git(
        root,
        &[
            "diff",
            "--cached",
            "--quiet",
            "--ita-visible-in-index",
            tree,
            "--",
        ],
    )
    .is_ok()
}

fn staged_tree(root: &Path) -> Result<String, String> {
    let tree = run_git(root, &["write-tree"]).map_err(|error| {
        format!("Cannot save staged changes for Undo; resolve any unmerged files first: {error}")
    })?;
    Ok(String::from_utf8(tree)
        .map_err(|e| e.to_string())?
        .trim()
        .to_string())
}

fn restore_plan(
    root: &Path,
    current: &str,
    target: &str,
    stage: &Path,
) -> Result<Vec<RestoreFile>, String> {
    let raw = run_git(
        root,
        &[
            "diff-tree",
            "-r",
            "-z",
            "--no-renames",
            "--no-commit-id",
            "--no-abbrev",
            "--relative",
            current,
            target,
            "--",
            ".",
        ],
    )?;
    let mut records = raw.split(|byte| *byte == 0).filter(|row| !row.is_empty());
    let mut plan = Vec::new();
    let repo = repository_root(root)?;
    let prefix = root.strip_prefix(&repo).map_err(|e| e.to_string())?;
    let attributes = RestoreAttributes::new(root, current, target, stage)?;
    while let Some(header) = records.next() {
        let relative = std::str::from_utf8(records.next().ok_or("Invalid rewind path.")?)
            .map_err(|e| e.to_string())?;
        let relative = resolve_turn_path(relative)?;
        let fields: Vec<_> = std::str::from_utf8(header)
            .map_err(|e| e.to_string())?
            .split_whitespace()
            .collect();
        if fields.len() != 5 || !fields[0].starts_with(':') {
            return Err("Invalid rewind file status.".into());
        }
        for mode in [&fields[0][1..], fields[1]] {
            if mode == "160000" {
                return Err("Cannot rewind changes to a submodule.".into());
            }
            if !matches!(mode, "000000" | "100644" | "100755" | "120000") {
                return Err("Cannot rewind this kind of file.".into());
            }
        }
        let mode = (fields[1] != "000000").then(|| fields[1].to_string());
        let source = stage.join(format!("blob-{}", plan.len()));
        if let Some(mode) = &mode {
            let file = std::fs::File::create(&source).map_err(|e| e.to_string())?;
            let filter_path = format!("--path={}", path_to_js(&prefix.join(&relative)));
            let args = if mode == "120000" {
                vec!["cat-file", "blob", fields[3]]
            } else {
                vec!["cat-file", "--filters", &filter_path, fields[3]]
            };
            let mut command = if mode == "120000" {
                git_command(root, &args)
            } else {
                attributes.command(&args)
            };
            checked_output(command.stdout(file))?;
        }
        plan.push(RestoreFile {
            relative,
            snapshotted: fields[0] != ":000000",
            mode,
            source,
            permissions: None,
            parent_modes: Vec::new(),
        });
    }
    plan.sort_by(|a, b| a.relative.cmp(&b.relative));
    Ok(plan)
}

/// A restored path must remain visible to the next snapshot, otherwise Undo
/// could report success while leaving an ignored, untracked file behind.
fn check_ignored_restores(
    root: &Path,
    target: &str,
    head: Option<&str>,
    current: &str,
    plan: &[RestoreFile],
    stage: &Path,
    head_moved: bool,
) -> Result<(), String> {
    let repo = repository_root(root)?;
    let prefix = root.strip_prefix(&repo).map_err(|e| e.to_string())?;
    let tracked: HashSet<Vec<u8>> = if let Some(head) = head {
        run_git(
            root,
            &["ls-tree", "-r", "--full-tree", "-z", "--name-only", head],
        )?
        .split(|byte| *byte == 0)
        .filter(|row| !row.is_empty())
        .map(|row| row.to_vec())
        .collect()
    } else {
        HashSet::new()
    };
    let listing = run_git(root, &["ls-tree", "-r", "--full-tree", "-z", target])?;
    let mut candidates = HashSet::new();
    for row in listing
        .split(|byte| *byte == 0)
        .filter(|row| !row.is_empty())
    {
        let path = row
            .splitn(2, |byte| *byte == b'\t')
            .nth(1)
            .ok_or("Invalid snapshot path.")?;
        let relative = std::str::from_utf8(path).map_err(|e| e.to_string())?;
        // Include unchanged files: restoring .gitignore alone can hide one.
        if Path::new(relative).strip_prefix(prefix).is_ok() && !tracked.contains(path) {
            candidates.insert(path.to_vec());
        }
    }
    // Only rule or HEAD changes can expose currently ignored files. Use the
    // captured tree's index, since a user's force-staged path may be ignored by
    // capture_workspace. Inspect leaves: a directory's children can have
    // different ignore rules. Ordinary code rewinds avoid this traversal.
    let ignored = if head_moved
        || plan.iter().any(|file| {
            Path::new(&file.relative)
                .file_name()
                .is_some_and(|name| name == ".gitignore")
        }) {
        let index = stage.join("ignore-index");
        checked_output(git_command(root, &["read-tree", current]).env("GIT_INDEX_FILE", &index))?;
        checked_output(
            git_command(
                root,
                &[
                    "ls-files",
                    "--others",
                    "--ignored",
                    "--exclude-standard",
                    "-z",
                    "--",
                    ".",
                ],
            )
            .env("GIT_INDEX_FILE", &index),
        )?
    } else {
        Vec::new()
    };
    let ignored: HashSet<_> = ignored
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(|path| {
            std::str::from_utf8(path)
                .map(|path| path_to_js(&prefix.join(path)).into_bytes())
                .map_err(|e| e.to_string())
        })
        .collect::<Result<_, _>>()?;
    if !ignored.is_disjoint(&tracked) {
        return Err(
            "Cannot move the branch to a commit that would track an ignored private file.".into(),
        );
    }
    if candidates.is_empty() && ignored.is_empty() {
        return Ok(());
    }
    let paths: BTreeSet<_> = candidates.union(&ignored).cloned().collect();
    let worktree = stage.join("ignore-worktree");
    std::fs::create_dir(&worktree).map_err(|e| e.to_string())?;
    project_ignore_files(&repo, prefix, plan, &paths, &worktree)?;
    let input = stage.join("ignore-candidates");
    let mut bytes = Vec::new();
    for path in paths {
        // Leading colons in real filenames must not become pathspec magic.
        bytes.extend_from_slice(b"./");
        bytes.extend_from_slice(&path);
        bytes.push(0);
    }
    std::fs::write(&input, bytes).map_err(|e| e.to_string())?;
    let git_dir = String::from_utf8(run_git(root, &["rev-parse", "--absolute-git-dir"])?)
        .map_err(|e| e.to_string())?;
    let result = git_command(&worktree, &["check-ignore", "--no-index", "-z", "--stdin"])
        .env_remove("GIT_LITERAL_PATHSPECS")
        .env("GIT_DIR", git_dir.trim_end_matches(['\r', '\n']))
        .env("GIT_WORK_TREE", &worktree)
        .stdin(std::fs::File::open(input).map_err(|e| e.to_string())?)
        .output()
        .map_err(|e| e.to_string())?;
    if !matches!(result.status.code(), Some(0 | 1)) {
        return Err(format!(
            "Could not check ignored rewind paths: {}",
            String::from_utf8_lossy(&result.stderr).trim()
        ));
    }
    let projected: HashSet<Vec<u8>> = result
        .stdout
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(|path| path.strip_prefix(b"./").unwrap_or(path).to_vec())
        .collect();
    if !candidates.is_disjoint(&projected) {
        return Err("Cannot restore an ignored file that a later undo could not capture.".into());
    }
    if !ignored.is_subset(&projected) {
        return Err(
            "Cannot change ignore rules that would expose private files to a later undo.".into(),
        );
    }
    Ok(())
}

/// Materialize only the ignore files that apply to the candidate paths. Each
/// comes from the live checkout unless the restore plan replaces or deletes it;
/// this includes ignored ignore files and ancestors of a nested workspace.
fn project_ignore_files(
    repo: &Path,
    prefix: &Path,
    plan: &[RestoreFile],
    paths: &BTreeSet<Vec<u8>>,
    worktree: &Path,
) -> Result<(), String> {
    let planned: BTreeMap<_, _> = plan
        .iter()
        .map(|file| (file.relative.as_str(), file))
        .collect();
    let mut rules = BTreeSet::new();
    for path in paths {
        let path = Path::new(std::str::from_utf8(path).map_err(|e| e.to_string())?);
        let mut parent = path.parent();
        while let Some(dir) = parent {
            rules.insert(dir.join(".gitignore"));
            parent = dir.parent();
        }
    }
    for rule in rules {
        let change = rule
            .strip_prefix(prefix)
            .ok()
            .and_then(|relative| planned.get(path_to_js(relative).as_str()));
        let source = if let Some(file) = change {
            match file.mode.as_deref() {
                Some("100644" | "100755") => file.source.clone(),
                _ => continue,
            }
        } else {
            let path = repo.join(&rule);
            match std::fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() => path,
                Ok(_) => continue,
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) =>
                {
                    continue
                }
                Err(error) => return Err(format!("Could not read an ignore file: {error}")),
            }
        };
        let relative = resolve_turn_path(&path_to_js(&rule))?;
        let destination = worktree.join(relative);
        std::fs::create_dir_all(destination.parent().ok_or("Invalid ignore file path.")?)
            .map_err(|e| e.to_string())?;
        std::fs::copy(source, destination).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn symlink_bytes(file: &RestoreFile) -> Result<Vec<u8>, String> {
    if std::fs::metadata(&file.source)
        .map_err(|e| e.to_string())?
        .len()
        > MAX_TEXT_FILE_BYTES
    {
        return Err("The saved symlink target is too long.".into());
    }
    let bytes = std::fs::read(&file.source).map_err(|e| e.to_string())?;
    validate_symlink(&bytes)?;
    Ok(bytes)
}

fn preflight(root: &Path, plan: &[RestoreFile]) -> Result<(), String> {
    let removals: HashSet<_> = plan.iter().map(|file| file.relative.as_str()).collect();
    for file in plan {
        check_parents(root, &file.relative, &removals)?;
        let path = root.join(&file.relative);
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => check_directory(root, &path, &removals)?,
            Ok(meta) if meta.is_file() || meta.file_type().is_symlink() => {
                if !file.snapshotted {
                    return Err(
                        "Cannot overwrite an ignored or unsnapshotted file while rewinding.".into(),
                    );
                }
            }
            Ok(_) => return Err("Cannot rewind a special filesystem entry.".into()),
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) => {}
            Err(error) => return Err(format!("Could not check a rewind path: {error}")),
        }
        if file.mode.as_deref() == Some("120000") {
            let bytes = symlink_bytes(file)?;
            // Check OS symlink constraints before mutating any project path.
            write_symlink(&file.source.with_extension("link"), &bytes)?;
        }
    }
    Ok(())
}

fn check_parents(root: &Path, relative: &str, removals: &HashSet<&str>) -> Result<(), String> {
    let mut path = root.to_path_buf();
    let parts: Vec<_> = relative.split('/').collect();
    for part in &parts[..parts.len() - 1] {
        path.push(part);
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err("Cannot rewind through a symlinked parent directory.".into())
            }
            Ok(meta) if !meta.is_dir() => {
                if removals.contains(
                    path.strip_prefix(root)
                        .map_err(|e| e.to_string())?
                        .to_str()
                        .ok_or("Invalid rewind path.")?,
                ) {
                    break;
                }
                return Err("A file blocks a rewind directory.".into());
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => return Err(format!("Could not check a rewind directory: {error}")),
        }
    }
    Ok(())
}

fn check_directory(root: &Path, path: &Path, removals: &HashSet<&str>) -> Result<(), String> {
    for entry in std::fs::read_dir(path).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            check_directory(root, &entry.path(), removals)?;
        } else if !removals.contains(
            path_to_js(entry.path().strip_prefix(root).map_err(|e| e.to_string())?).as_str(),
        ) {
            return Err(
                "Cannot replace a directory containing ignored or unsnapshotted files.".into(),
            );
        }
    }
    Ok(())
}

fn apply_plan(
    root: &Path,
    plan: &[RestoreFile],
    touched: &mut HashSet<String>,
) -> Result<(), String> {
    let mut order: Vec<_> = plan.iter().collect();
    order.sort_by_key(|file| std::cmp::Reverse(file.relative.matches('/').count()));
    for file in &order {
        let path = root.join(&file.relative);
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => {
                remove_empty_directories(&path)?;
                touched.insert(file.relative.clone());
            }
            Ok(_) => {
                std::fs::remove_file(&path).map_err(|e| e.to_string())?;
                touched.insert(file.relative.clone());
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) => {}
            Err(error) => return Err(error.to_string()),
        }
        prune_parents(root, &path)?;
    }
    for file in plan {
        let Some(mode) = &file.mode else { continue };
        check_parents(root, &file.relative, &HashSet::new())?;
        let path = root.join(&file.relative);
        for (parent, mode) in file.parent_modes.iter().rev() {
            if !parent.exists() {
                #[cfg_attr(not(unix), allow(unused_mut))]
                let mut builder = std::fs::DirBuilder::new();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    builder.mode(*mode & 0o777);
                }
                builder.create(parent).map_err(|e| e.to_string())?;
                set_file_mode(parent, Some(*mode))?;
            }
        }
        std::fs::create_dir_all(path.parent().ok_or("Invalid rewind path.")?)
            .map_err(|e| e.to_string())?;
        if mode == "040000" {
            std::fs::create_dir(&path).map_err(|e| e.to_string())?;
            touched.insert(file.relative.clone());
            set_file_mode(&path, file.permissions)?;
        } else if mode == "120000" {
            write_symlink(&path, &symlink_bytes(file)?)?;
            touched.insert(file.relative.clone());
        } else {
            // create_new also refuses a symlink that appeared after preflight.
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(file.permissions.unwrap_or(0o666) & 0o777);
            }
            let mut output = options.open(&path).map_err(|e| e.to_string())?;
            touched.insert(file.relative.clone());
            set_file_mode(
                &path,
                file.permissions
                    .or(Some(if mode == "100755" { 0o755 } else { 0o644 })),
            )?;
            let mut source = std::fs::File::open(&file.source).map_err(|e| e.to_string())?;
            std::io::copy(&mut source, &mut output).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn remove_empty_directories(path: &Path) -> Result<(), String> {
    for entry in std::fs::read_dir(path).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            return Err("A file appeared in a directory being rewound.".into());
        }
        remove_empty_directories(&entry.path())?;
    }
    std::fs::remove_dir(path).map_err(|e| e.to_string())
}

fn prune_parents(root: &Path, path: &Path) -> Result<(), String> {
    let mut parent = path.parent();
    while let Some(dir) = parent.filter(|dir| *dir != root && dir.starts_with(root)) {
        match std::fs::remove_dir(dir) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::DirectoryNotEmpty | std::io::ErrorKind::NotADirectory
                ) =>
            {
                break
            }
            Err(error) => {
                return Err(format!(
                    "Could not remove an empty rewind directory: {error}"
                ))
            }
        }
        parent = dir.parent();
    }
    Ok(())
}

fn validate_symlink(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() || bytes.contains(&0) {
        return Err("The saved symlink target is invalid.".into());
    }
    #[cfg(not(unix))]
    return Err("Rewinding symlinks is not supported on this platform.".into());
    #[cfg(unix)]
    Ok(())
}

fn write_symlink(path: &Path, bytes: &[u8]) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        std::os::unix::fs::symlink(std::ffi::OsStr::from_bytes(bytes), path)
            .map_err(|e| e.to_string())
    }
    #[cfg(not(unix))]
    {
        let _ = (path, bytes);
        Err("Rewinding symlinks is not supported on this platform.".into())
    }
}
