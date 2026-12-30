//! Protect finished turns in overlapping folders, including edits made by shell tools.
use super::*;
use crate::checkpoint::turn::{git_paths, review_comparison_path};

pub(super) enum Boundary<'a> {
    Turn(&'a RecordedTurn),
    Undo(u64),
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

impl CheckpointStore {
    /// Even a committed change, or one the restore keeps, must pin the branch.
    pub(super) fn check_shared_rewind(
        &self,
        session: &str,
        root: &Path,
        boundary: Boundary<'_>,
        current: &str,
        target: &str,
        head: Option<&str>,
    ) -> Result<bool, String> {
        let (since, action) = match boundary {
            Boundary::Turn(turn) => (turn.started_at.unwrap_or(0), "rewind"),
            Boundary::Undo(time) => (time, "undo the rewind"),
        };
        let root = review_comparison_path(root);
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
                let turn = saved.turn;
                if turn.error.is_none()
                    && turn.before.is_some()
                    && turn.after.is_some()
                    && (cwd.starts_with(&root) || root.starts_with(&cwd))
                {
                    others.push((entry.file_name().to_string_lossy().into_owned(), cwd, turn));
                }
            }
        }
        if others.is_empty() {
            return Ok(false);
        }

        let mut mine = HashSet::new();
        if others.iter().any(|(_, _, turn)| turn.shared) {
            if let Boundary::Turn(turn) = boundary {
                mine.extend(turn.edited.iter().cloned());
            }
            let mut latest: Option<RecordedTurn> = None;
            for saved in recent_turns(&self.session_dir(session), since)? {
                let cwd = review_comparison_path(Path::new(&saved.cwd));
                mine.extend(
                    saved
                        .turn
                        .edited
                        .iter()
                        .filter_map(|p| relative_to(&root, &cwd, p)),
                );
                if latest
                    .as_ref()
                    .is_none_or(|turn| turn.finished_at <= saved.turn.finished_at)
                {
                    latest = Some(saved.turn);
                }
            }
            // This chat's report only clears a file that is still as its last
            // turn left it. A later write may be another chat's shell edit.
            // When that cannot be checked, clear nothing: refusing is the safe side.
            let later = latest.and_then(|turn| turn.after).and_then(|after| {
                git_paths(
                    &root,
                    &[
                        "diff-tree",
                        "-r",
                        "-z",
                        "--no-renames",
                        "--name-only",
                        "--relative",
                        &after,
                        current,
                        "--",
                        ".",
                    ],
                )
                .ok()
            });
            match later {
                Some(later) => mine.retain(|path| !later.contains(path)),
                None => mine.clear(),
            }
        }

        // Compare modes and object IDs (including absence) from the two
        // recorded diffs. No extra Git command per file or per after tree.
        let mut at_risk: BTreeMap<_, _> = tree_changes(&root, current, target, false)?
            .into_iter()
            .map(|change| (change.relative, change.after))
            .collect();
        if let Some(head) = head {
            let dirty = git_paths(
                &root,
                &[
                    "diff-tree",
                    "-r",
                    "-z",
                    "--no-renames",
                    "--name-only",
                    "--relative",
                    current,
                    head,
                    "--",
                    ".",
                ],
            )?;
            at_risk.retain(|path, _| dirty.contains(path));
        }
        let mut shared = false;
        let mut files = BTreeSet::new();
        let mut chats = BTreeSet::new();
        for (id, cwd, turn) in others {
            // A deletion may have removed a nested chat's entire folder.
            // Its snapshots are still readable from the containing checkout.
            let base = if cwd.is_dir() { &cwd } else { &root };
            // Only the paths and blobs matter here, so skip the line counts.
            let (Some(before), Some(after)) = (turn.before.as_deref(), turn.after.as_deref())
            else {
                continue;
            };
            let changed = match tree_changes(base, before, after, false) {
                Ok(changed) => changed,
                // The folder is gone and so are its snapshots (it was its own
                // repository), so nothing of this turn is left to protect here.
                Err(_) if !cwd.is_dir() => continue,
                Err(e) => return Err(e),
            };
            for change in changed {
                let Some(path) = relative_to(&root, base, &change.relative) else {
                    continue;
                };
                let Some(theirs) = relative_to(&cwd, base, &change.relative) else {
                    continue;
                };
                shared = true;
                if at_risk.is_empty() {
                    return Ok(true);
                }
                if at_risk
                    .get(&path)
                    .is_some_and(|target| *target != change.after)
                    && (!turn.shared || turn.edited.contains(&theirs) || !mine.contains(&path))
                {
                    files.insert(path);
                    chats.insert(id.clone());
                }
            }
        }
        if let Some(first) = files.first() {
            let more = match files.len() - 1 {
                0 => String::new(),
                n => format!(" and {n} more"),
            };
            let ids = chats.into_iter().collect::<Vec<_>>().join(",");
            return Err(format!(
                "Cannot {action}: another chat changed files in this folder after this point ({first}{more}). Commit or move its changes first. [chats:{ids}]"
            ));
        }
        Ok(shared)
    }
}
