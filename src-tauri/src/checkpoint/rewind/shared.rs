//! Protect what other chats did in an overlapping folder, including edits made by shell tools.
use super::*;
use crate::checkpoint::turn::review_comparison_path;

#[derive(Clone, Copy)]
pub(super) enum Boundary<'a> {
    Turn(&'a RecordedTurn),
    Undo(u64),
    Merge,
}

#[derive(Clone, Copy)]
pub(super) enum Current<'a> {
    Tree(&'a str),
    Paths(&'a scoped::Preview),
}

impl Current<'_> {
    fn changes_to(&self, root: &Path, tree: &str) -> Result<Vec<Change>, String> {
        match self {
            Self::Tree(current) => tree_changes(root, current, tree, false),
            Self::Paths(preview) => preview.changes(root, tree, true),
        }
    }
}

impl Boundary<'_> {
    fn since(&self) -> u64 {
        match self {
            Self::Turn(turn) => turn.started_at.unwrap_or(0),
            Self::Undo(time) => *time,
            Self::Merge => 0,
        }
    }
}

struct OtherTurn {
    id: String,
    cwd: PathBuf,
    turn: RecordedTurn,
    same_repo: bool,
}

struct NetChange {
    before: Option<Blob>,
    after: Option<Blob>,
    /// The branch tip and the time when the turn that left `after` began.
    head: Option<String>,
    started_at: Option<u64>,
}

pub(super) fn modified_ms(path: &Path) -> Result<u64, String> {
    let modified = std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .map_err(|e| e.to_string())?;
    Ok(modified
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64)
}

fn recent_turns(dir: &Path, since: u64) -> Result<Vec<SavedTurn>, String> {
    let entries = match std::fs::read_dir(dir.join("turns")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.to_string()),
    };
    let mut recent = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        // Allow coarse filesystem timestamps. The recorded finish time wins
        // even if listing history rewrote the file to cache its stats.
        let modified = modified_ms(&path)?;
        if modified < since.saturating_sub(2_000) {
            continue;
        }
        let saved: SavedTurn = read_json(&path)?;
        if saved.turn.finished_at.unwrap_or(modified) >= since {
            recent.push(saved);
        }
    }
    Ok(recent)
}

fn relative_to(root: &Path, cwd: &Path, path: &str) -> Option<String> {
    cwd.join(path).strip_prefix(root).ok().map(path_to_js)
}

// Merge looks back through the whole chat. A later commit may already have
// replaced its result. Only count a commit that put this blob at this path,
// or removed the path when the result was a deletion: --find-object also
// matches a commit that merely removed the blob. Only
// commits made since the chat last changed the path count: an older commit of
// the same contents says nothing about what it wrote afterwards. So the
// commit must build on the tip that turn started from, and be dated no
// earlier than the turn: a merge can bring in older commits, and a rebase
// makes new copies of them.
fn committed_since(root: &Path, path: &str, change: &NetChange, tip: &str) -> bool {
    let (Some(start), Some(started_at)) = (&change.head, change.started_at) else {
        return false;
    };
    if start == tip {
        return false;
    }
    // A result that is a deletion has no blob to look for: read every commit
    // that touched the path and count one that removed it.
    let find = change
        .after
        .as_ref()
        .map(|blob| format!("--find-object={}", blob.oid));
    let range = format!("{start}..{tip}");
    let mut args = vec![
        "log",
        "--format=%ct",
        "--raw",
        "-z",
        "--no-color",
        "--no-abbrev",
        "--no-renames",
        "--full-history",
        "--ancestry-path",
        "-m",
    ];
    args.extend(find.as_deref());
    args.extend(["--end-of-options", &range, "--", path]);
    // The starting commit can be gone after a rebase and a cleanup. Then
    // nothing shows the result was committed, so it still blocks.
    let Ok(raw) = run_git(root, &args) else {
        return false;
    };
    // Each commit prints its time, then raw headers. With renames off, each
    // header is followed by exactly one path. A pathspec also matches
    // children if this used to be a directory. Commit times are whole
    // seconds, so a commit in the second the turn began may have come first
    // and does not count.
    let mut recent = false;
    let mut records = raw.split(|b| *b == 0);
    while let Some(record) = records.next() {
        let record = record.strip_prefix(b"\n").unwrap_or(record);
        if !record.starts_with(b":") {
            let seconds = std::str::from_utf8(record)
                .ok()
                .and_then(|text| text.parse::<u64>().ok());
            recent = seconds.is_some_and(|seconds| seconds.saturating_mul(1000) > started_at);
            continue;
        }
        let name = records.next();
        let mut fields = record.split(|b| *b == b' ');
        let (mode, oid) = (fields.nth(1), fields.nth(1));
        let same = match &change.after {
            Some(blob) => mode == Some(blob.mode.as_bytes()) && oid == Some(blob.oid.as_bytes()),
            None => mode == Some(b"000000") && fields.next() == Some(b"D"),
        };
        if recent && name == Some(path.as_bytes()) && same {
            return true;
        }
    }
    false
}

impl CheckpointStore {
    /// Refuse a restore that would overwrite a file another chat's turn changed
    /// here since the boundary, unless that change is committed, already gone,
    /// or kept by the restore.
    ///
    /// A recording holds everything that changed in the folder while its turn
    /// ran, so two chats working at once cannot be told apart: a file either of
    /// them may have written counts as the other's. Edit reports do not settle
    /// it, because shell commands write files without reporting.
    ///
    /// Returns whether any other chat worked in this repository since the
    /// boundary, in this folder or another. If so the caller must leave the
    /// branch tip and the staging area alone: both belong to the whole
    /// repository, and a turn that only committed or only staged shows no file
    /// change to check.
    pub(super) fn check_shared_rewind(
        &self,
        session: &str,
        root: &Path,
        boundary: Boundary<'_>,
        current: Current<'_>,
        target: &str,
        head: Option<&str>,
    ) -> Result<bool, String> {
        let root = review_comparison_path(root);
        let (others, elsewhere) = self.other_turns(session, &root, &boundary)?;
        if others.is_empty() {
            return Ok(elsewhere);
        }
        if let Some(reason) = self.shared_blocker(&root, others, boundary, current, target, head)? {
            return Err(reason);
        }
        Ok(true)
    }

    /// Merge stages every change in the folder, including untracked files.
    pub(crate) fn check_shared_merge(
        &self,
        session: &str,
        root: &Path,
    ) -> Result<Option<String>, String> {
        self.exclusive(|store| {
            let root = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
            let mut active = Vec::new();
            for (dir, _) in store.active_turns(&root, session)? {
                let id = dir.file_name().ok_or("Missing active chat id")?;
                active.push(id.to_string_lossy().into_owned());
            }
            if !active.is_empty() {
                active.sort();
                let ids = active.join(",");
                return Ok(Some(format!(
                    "Cannot merge: another chat is working in this folder right now. Wait for its turn to end. [chats:{ids}]"
                )));
            }
            if !store.root.try_exists().map_err(|e| e.to_string())?
                || run_git(&root, &["status", "--porcelain", "--untracked-files=normal"])?.is_empty()
            {
                return Ok(None);
            }
            let boundary = Boundary::Merge;
            let (others, _) = store.other_turns(session, &root, &boundary)?;
            if others.is_empty() {
                return Ok(None);
            }
            let (_, reason) = capture_workspace_checked(&root, WorkspaceCapture::MergePreview, |current, tip| {
                let head = tip.ok_or("Cannot merge: could not read the worktree's HEAD.")?;
                store.shared_blocker(&root, others, boundary, Current::Tree(current), head, Some(head))
            })?;
            Ok(reason)
        })
    }

    fn other_turns(
        &self,
        session: &str,
        root: &Path,
        boundary: &Boundary<'_>,
    ) -> Result<(Vec<OtherTurn>, bool), String> {
        let since = boundary.since();
        // Only restore needs to know about sibling folders in the same repo.
        let repo = match boundary {
            Boundary::Merge => None,
            _ => repository_root(root).ok(),
        };
        let mut elsewhere = false;
        let mut others = Vec::new();
        for entry in std::fs::read_dir(&self.root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_name() == session
                || !entry.file_type().map_err(|e| e.to_string())?.is_dir()
            {
                continue;
            }
            for saved in recent_turns(&entry.path(), since)? {
                let cwd = review_comparison_path(Path::new(&saved.cwd));
                let same_repo = repo.as_deref().is_some_and(|repo| {
                    std::fs::canonicalize(&saved.repo).is_ok_and(|theirs| theirs == repo)
                });
                if cwd.starts_with(root) || root.starts_with(&cwd) {
                    others.push(OtherTurn {
                        id: entry.file_name().to_string_lossy().into_owned(),
                        cwd,
                        turn: saved.turn,
                        same_repo,
                    });
                } else if same_repo {
                    elsewhere = true;
                }
            }
        }
        Ok((others, elsewhere))
    }

    fn shared_blocker(
        &self,
        root: &Path,
        mut others: Vec<OtherTurn>,
        boundary: Boundary<'_>,
        current: Current<'_>,
        target: &str,
        head: Option<&str>,
    ) -> Result<Option<String>, String> {
        let since = boundary.since();
        // Only a rewind has a snapshot of the folder at the boundary.
        let (action, at_boundary) = match boundary {
            Boundary::Turn(turn) => {
                // Look for turns from the start of the capture, but include
                // starts through its end when judging who was running.
                let until = turn.baseline_finished_at.unwrap_or(since).max(since);
                ("rewind", Some((target, until)))
            }
            Boundary::Undo(_) => ("undo the rewind", None),
            Boundary::Merge => ("merge", None),
        };
        // Merge compares against HEAD, so every uncommitted path is at risk.
        let mut at_risk: BTreeMap<_, _> = current
            .changes_to(root, target)?
            .into_iter()
            .map(|change| (change.relative, (change.before, change.after)))
            .collect();
        // Committed work is safe: the branch keeps it whatever the folder holds.
        let mut committed = BTreeMap::new();
        if let Some(head) = head.filter(|head| *head != target) {
            committed = current
                .changes_to(root, head)?
                .into_iter()
                .map(|change| (change.relative, change.after))
                .collect();
            at_risk.retain(|path, _| committed.contains_key(path));
        }
        if at_risk.is_empty() {
            return Ok(None);
        }

        // What each chat did to each path over the whole period: how the path
        // was before its first change and how its last change left it. A chat
        // that moved its work away again leaves the path as it found it.
        others.sort_by(|a, b| {
            (&a.id, a.turn.started_at, a.turn.finished_at).cmp(&(
                &b.id,
                b.turn.started_at,
                b.turn.finished_at,
            ))
        });
        let mut theirs: BTreeMap<(String, String, usize), NetChange> = BTreeMap::new();
        let mut unknown = BTreeSet::new();
        for (index, other) in others.into_iter().enumerate() {
            let OtherTurn {
                id,
                cwd,
                turn,
                same_repo,
            } = other;
            // Turns saved by older versions carry no times, so their order is
            // unknown. Judge each of those by itself instead of joining them.
            let slot = if turn.started_at.is_some() {
                0
            } else {
                index + 1
            };
            // A turn that was already running at the boundary recorded its
            // start too early: a file it changed before the boundary and
            // changed back after shows no change against that start. Judge it
            // from the boundary instead. (A nested repository cannot read this
            // one's snapshots, so its turns keep their own start.) A turn
            // continued after a reload starts where the interrupted one stopped.
            let running = at_boundary.filter(|(_, until)| {
                same_repo && turn.started_at.is_some_and(|at| at <= *until)
            });
            let before = match running {
                Some((tree, _)) => Some(tree.to_string()),
                None => self.turn_baseline(&id, &turn)?,
            };
            let Some(before) = before.as_deref() else {
                // Nothing was recorded, so any file could be this turn's work.
                unknown.insert(id);
                continue;
            };
            // Without a closing snapshot, everything since the turn began may
            // be its work.
            // A deletion may have removed a nested chat's entire folder.
            // Its snapshots are still readable from the containing checkout.
            let base = if cwd.is_dir() { &cwd } else { root };
            let (base, changes) = match (turn.after.as_deref(), current) {
                (Some(after), _) | (None, Current::Tree(after)) => {
                    (base, tree_changes(base, before, after, false))
                }
                (None, Current::Paths(preview)) => (root, preview.changes(root, before, false)),
            };
            let mut changed = match changes {
                Ok(changed) => changed,
                // The folder is gone and so are its snapshots (it was its own
                // repository), so nothing of this turn is left to protect here.
                Err(_) if !cwd.is_dir() => continue,
                Err(e) => return Err(e),
            };
            // Two turns of one chat can fit inside a slow baseline. A change
            // back to the target is invisible against that target. Count it
            // only if this chat recorded a change back to the original file.
            if running.is_some()
                && turn.started_at.is_some_and(|at| at > since)
                && theirs.keys().any(|(chat, _, _)| chat == &id)
            {
                if let (Some(start), Some(end)) = (self.turn_baseline(&id, &turn)?, &turn.after) {
                    for change in tree_changes(base, &start, end, false)? {
                        let Some(path) = relative_to(root, base, &change.relative) else {
                            continue;
                        };
                        if theirs
                            .get(&(id.clone(), path, slot))
                            .is_some_and(|net| net.before == change.after)
                        {
                            changed.push(change);
                        }
                    }
                }
            }
            for change in changed {
                // Outside its own folder a snapshot only follows the branch.
                if !base.join(&change.relative).starts_with(&cwd) {
                    continue;
                }
                let Some(path) = relative_to(root, base, &change.relative) else {
                    continue;
                };
                if !at_risk.contains_key(&path) {
                    continue;
                }
                match theirs.entry((id.clone(), path, slot)) {
                    std::collections::btree_map::Entry::Vacant(entry) => {
                        entry.insert(NetChange {
                            before: change.before,
                            after: change.after,
                            head: turn.head.clone(),
                            started_at: turn.started_at,
                        });
                    }
                    std::collections::btree_map::Entry::Occupied(mut entry) => {
                        let net = entry.get_mut();
                        net.after = change.after;
                        net.head = turn.head.clone();
                        net.started_at = turn.started_at;
                    }
                }
            }
        }

        let mut files = BTreeSet::new();
        let mut chats = BTreeSet::new();
        for ((id, path, _), change) in &theirs {
            let (before, after) = (&change.before, &change.after);
            let Some((now, wanted)) = at_risk.get(path) else {
                continue;
            };
            // Nothing of this chat's is lost when its changes cancelled out,
            // the restore keeps its result, the path is back as it found it,
            // or its result is committed.
            if before == after
                || wanted == after
                || now == before
                || committed.get(path) == Some(after)
                || (matches!(boundary, Boundary::Merge)
                    && committed_since(root, path, change, target))
            {
                continue;
            }
            files.insert(path.clone());
            chats.insert(id.clone());
        }
        if !unknown.is_empty() {
            files.extend(at_risk.keys().cloned());
            chats.extend(unknown);
        }
        if let Some(first) = files.first() {
            let more = match files.len() - 1 {
                0 => String::new(),
                n => format!(" and {n} more"),
            };
            let ids = chats.into_iter().collect::<Vec<_>>().join(",");
            return Ok(Some(format!(
                "Cannot {action}: files in this folder changed while another chat was working here ({first}{more}). Commit or move those changes first. [chats:{ids}]"
            )));
        }
        Ok(None)
    }
}

#[cfg(test)]
impl CheckpointStore {
    /// For tests outside this module: a store, and turns recorded in it.
    pub(crate) fn for_tests(root: PathBuf) -> Self {
        Self::new(root)
    }

    pub(crate) fn begin_test_turn(&self, session: &str, cwd: &Path, id: &str) {
        self.begin_turn(session, cwd.to_str().unwrap(), id).unwrap();
    }

    pub(crate) fn finish_test_turn(&self, session: &str, cwd: &Path, id: &str) {
        self.finish_turn(session, cwd.to_str().unwrap(), id)
            .unwrap();
    }
}
