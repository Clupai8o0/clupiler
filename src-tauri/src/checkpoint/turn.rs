//! Git-backed recordings of workspace changes during a turn. These snapshots
//! record what changed. Shared reviews require successful edit evidence for
//! each displayed file, without inferring which process owns individual lines.
use super::history::*;
use super::*;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy)]
enum Snapshot {
    Before,
    After,
}

impl Snapshot {
    fn saved_ref(self, repo: String, turn: RecordedTurn) -> Option<(String, String)> {
        let oid = match self {
            Self::Before => turn.before,
            Self::After => turn.after,
        };
        oid.map(|oid| (repo, oid))
    }
}

impl CheckpointStore {
    pub(super) fn begin_turn_apart(
        &self,
        session_id: &str,
        cwd: &str,
        id: &str,
        edited_paths: Option<&[String]>,
    ) -> Result<(), String> {
        validate_id(session_id, "session")?;
        validate_id(id, "turn")?;
        let chat = self.chat_lock(session_id)?;
        let _chat = chat.lock().map_err(|_| "Chat checkpoint lock poisoned")?;
        let _files = self.workspace.read().map_err(|_| "Workspace lock poisoned")?;
        // A reload can cut a turn short after its start snapshot. Continue
        // takes that turn's end snapshot first, outside the store's lock like
        // any other, and after the edits the transcript confirmed for it.
        // Found and prepared in one hold: a chat deleted in between would
        // otherwise come back as a fresh running turn.
        enum Found {
            Interrupted(String, TurnReview),
            Start(Option<TurnReview>),
        }
        let found = self.exclusive(|store| {
            if let Some(paths) = edited_paths {
                store.capture_turn_paths(session_id, cwd, paths)?;
            }
            // A folder that cannot be read is reported by the start below.
            if let Some(old) = store.interrupted_turn(session_id, cwd).ok().flatten() {
                if let Some(ending) = store.prepare_finish(session_id, cwd, &old)? {
                    return Ok(Found::Interrupted(old, ending));
                }
            }
            store.prepare_begin(session_id, cwd, id, None).map(Found::Start)
        })?;
        #[cfg(test)]
        {
            let hook = self.capture_hook.lock().unwrap().clone();
            if let Some(hook) = hook {
                hook(session_id, "found");
            }
        }
        let prepared = match found {
            Found::Interrupted(old, ending) => {
                // The new turn is published in the same hold that saves the
                // old one's end. With a gap between the two, another chat's
                // whole turn could fit in and neither would be marked shared.
                let next = self.snapshot_prepared(session_id, &old, Snapshot::After, ending, |store| {
                    store.prepare_begin(session_id, cwd, id, Some(&old))
                })?;
                #[cfg(test)]
                {
                    let hook = self.capture_hook.lock().unwrap().clone();
                    if let Some(hook) = hook {
                        hook(session_id, "ended");
                    }
                }
                next
            }
            Found::Start(prepared) => prepared,
        };
        let Some(pending) = prepared else {
            return Ok(());
        };
        self.snapshot_prepared(session_id, id, Snapshot::Before, pending, |_| Ok(()))
    }

    /// The turn a reload left with a start snapshot and no end, if any.
    fn interrupted_turn(&self, session_id: &str, cwd: &str) -> Result<Option<String>, String> {
        let root = std::fs::canonicalize(project_root(cwd)?).map_err(|e| e.to_string())?;
        Ok(read_review(&self.session_dir(session_id))?
            .filter(|saved| saved.cwd == path_to_js(&root))
            .and_then(|saved| saved.active)
            .filter(|turn| turn.before.is_some() && turn.error.is_none())
            .map(|turn| turn.id))
    }

    pub(super) fn finish_turn_apart(
        &self,
        session_id: &str,
        cwd: &str,
        id: &str,
    ) -> Result<(), String> {
        self.capture_apart(session_id, id, Snapshot::After, |store| {
            store.prepare_finish(session_id, cwd, id)
        })
    }

    fn capture_apart(
        &self,
        session_id: &str,
        id: &str,
        snapshot: Snapshot,
        prepare: impl FnOnce(&Self) -> Result<Option<TurnReview>, String>,
    ) -> Result<(), String> {
        validate_id(session_id, "session")?;
        validate_id(id, "turn")?;
        // A retry or Continue in this chat can write the very same Git ref.
        // Wait for it without holding either the workspace or the store lock.
        let chat = self.chat_lock(session_id)?;
        let _chat = chat.lock().map_err(|_| "Chat checkpoint lock poisoned")?;
        let _files = self.workspace.read().map_err(|_| "Workspace lock poisoned")?;
        self.capture_held(session_id, id, snapshot, prepare)
    }

    /// One snapshot for a caller that holds the chat's lock and the workspace
    /// read lock: prepared and recorded inside the store's lock, Git outside it.
    fn capture_held(
        &self,
        session_id: &str,
        id: &str,
        snapshot: Snapshot,
        prepare: impl FnOnce(&Self) -> Result<Option<TurnReview>, String>,
    ) -> Result<(), String> {
        let Some(pending) = self.exclusive(prepare)? else {
            return Ok(());
        };
        self.snapshot_prepared(session_id, id, snapshot, pending, |_| Ok(()))
    }

    /// Takes the snapshot a prepared turn waits for: Git outside the store's
    /// lock, the result recorded inside it. `then` runs in that same hold, so
    /// no other chat can act between the record and what follows it.
    fn snapshot_prepared<T>(
        &self,
        session_id: &str,
        id: &str,
        snapshot: Snapshot,
        pending: TurnReview,
        then: impl FnOnce(&Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let started_at = pending.active.ok_or("Missing active turn")?.started_at;
        let side = match snapshot {
            Snapshot::Before => "before",
            Snapshot::After => "after",
        };
        let reference = turn_ref(session_id, id, side);
        let root = Path::new(&pending.cwd);
        #[cfg(test)]
        {
            let hook = self.capture_hook.lock().unwrap().clone();
            if let Some(hook) = hook {
                hook(session_id, side);
            }
        }
        let capture = capture_workspace(root, &reference);
        let dir = self.session_dir(session_id);
        let (stale, out) = self.exclusive(|store| {
            let stale = (|| {
                // Other chats can set shared and tool events can add paths while
                // Git runs. Only the matching active turn may take this result.
                let mut keep = None;
                if let Some(review) = read_review(&dir)? {
                    let active = review.active.as_ref().filter(|turn| turn.id == id);
                    if review.cwd == pending.cwd
                        && active.is_some_and(|turn| turn.started_at == started_at)
                    {
                        record_snapshot(&dir, review, snapshot, capture)?;
                        return Ok(None);
                    }
                    keep = review
                        .active
                        .filter(|turn| turn.id == id)
                        .and_then(|turn| snapshot.saved_ref(review.repo, turn));
                }
                let Ok(oid) = capture else {
                    return Ok(None);
                };
                // Continue may already have saved this turn with a different
                // snapshot. Keep that commit pinned when discarding the late one.
                let path = dir.join("turns").join(format!("{id}.json"));
                if keep.is_none() && path.try_exists().map_err(|e| e.to_string())? {
                    let saved: SavedTurn = read_json(&path)?;
                    if saved.turn.id == id {
                        keep = snapshot.saved_ref(saved.repo, saved.turn);
                    }
                }
                Ok::<_, String>(Some((oid, keep)))
            })()?;
            Ok((stale, then(store)))
        })?;
        if let Some((oid, keep)) = stale {
            let saved = match keep {
                Some((repo, saved)) if repo == pending.repo
                    || common_git_dir(root)? == common_git_dir(Path::new(&repo))? => Some(saved),
                _ => None,
            };
            discard_snapshot(root, &reference, &oid, saved.as_deref())?;
        }
        out
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn begin_turn(&self, session_id: &str, cwd: &str, id: &str) -> Result<(), String> {
        let Some(review) = self.prepare_begin(session_id, cwd, id, None)? else {
            return Ok(());
        };
        let reference = turn_ref(session_id, id, "before");
        let capture = capture_workspace(Path::new(&review.cwd), &reference);
        record_snapshot(&self.session_dir(session_id), review, Snapshot::Before, capture)
    }

    fn prepare_begin(
        &self,
        session_id: &str,
        cwd: &str,
        id: &str,
        finished: Option<&str>,
    ) -> Result<Option<TurnReview>, String> {
        validate_id(session_id, "session")?;
        validate_id(id, "turn")?;
        let root = std::fs::canonicalize(project_root(cwd)?).map_err(|e| e.to_string())?;
        let discovered = run_git(&root, &["rev-parse", "--show-toplevel"]);
        if let Err(error) = &discovered {
            if error.contains("not a git repository")
                && read_review(&self.session_dir(session_id))?.is_none()
            {
                // Preserve structured-edit review for folders without Git.
                self.ensure(session_id, cwd)?;
                return Ok(None);
            }
        }
        let dir = self.session_dir(session_id);
        let saved = read_review(&dir)?;
        if finished.is_some() && saved.is_none() {
            // The chat was deleted while its interrupted turn's end snapshot
            // ran. A new turn here would bring its folder back.
            return Ok(None);
        }
        let mut review = saved
            .filter(|saved| saved.cwd == path_to_js(&root))
            .unwrap_or(TurnReview {
                cwd: path_to_js(&root),
                repo: String::new(),
                active: None,
                latest: None,
            });
        let mut pending = review
            .active
            .clone()
            .filter(|turn| turn.before.is_some() && turn.error.is_none());
        if let Some(pending) = &pending {
            // A reload can interrupt checkpoint completion after the provider
            // already wrote files. Continue from that original boundary.
            self.finish_turn(session_id, cwd, &pending.id)?;
            review = read_review(&dir)?.ok_or("Missing continued turn review")?;
        } else if let Some(finished) = finished {
            // The caller already took that end snapshot outside the store's
            // lock. Other chats and tool events may have marked the turn since.
            pending = review
                .latest
                .clone()
                .filter(|turn| turn.id == finished && turn.before.is_some() && turn.error.is_none());
        }
        let mut turn = RecordedTurn {
            id: id.into(),
            before: pending.as_ref().and_then(|turn| turn.before.clone()),
            after: None,
            // A continued turn rewinds to the interrupted turn's finished state,
            // including any commits it made before the app reloaded.
            head: run_git(&root, &["rev-parse", "--verify", "HEAD"])
                .ok()
                .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string()),
            continued_from: pending.as_ref().map(|turn| turn.id.clone()),
            started_at: Some(unix_ms()?),
            baseline_finished_at: None,
            finished_at: None,
            shared: pending.as_ref().is_some_and(|turn| turn.shared),
            error: None,
            dismissed: BTreeSet::new(),
            edited: pending
                .as_ref()
                .map(|turn| turn.edited.clone())
                .unwrap_or_default(),
        };
        let prepared = (|| {
            review.repo = String::from_utf8(discovered?)
                .map_err(|e| e.to_string())?
                .trim_end_matches(['\r', '\n'])
                .to_string();
            // Shared checkouts can include another session's writes. Keep the
            // recorded diff exact, but never offer to restore those turns.
            for (other_dir, mut other) in self.active_turns(&root, session_id)? {
                turn.shared = true;
                if let Some(active) = other.active.as_mut() {
                    if active.shared {
                        continue;
                    }
                    active.shared = true;
                }
                write_review(&other_dir, &other)?;
            }
            if let Some(before) = &turn.before {
                let reference = turn_ref(session_id, id, "before");
                run_git(&root, &["update-ref", &reference, before])?;
            }
            Ok(())
        })();
        // Publish sharing and the pending turn together, even if setup failed.
        turn.error = prepared.as_ref().err().cloned();
        review.active = Some(turn);
        write_review(&dir, &review)?;
        prepared?;
        Ok(pending.is_none().then_some(review))
    }

    pub(super) fn finish_turn(&self, session_id: &str, cwd: &str, id: &str) -> Result<(), String> {
        let Some(review) = self.prepare_finish(session_id, cwd, id)? else {
            return Ok(());
        };
        let reference = turn_ref(session_id, id, "after");
        let capture = capture_workspace(Path::new(&review.cwd), &reference);
        record_snapshot(&self.session_dir(session_id), review, Snapshot::After, capture)
    }

    fn prepare_finish(
        &self,
        session_id: &str,
        cwd: &str,
        id: &str,
    ) -> Result<Option<TurnReview>, String> {
        validate_id(session_id, "session")?;
        validate_id(id, "turn")?;
        let Some(review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let Some(turn) = review.active.as_ref().filter(|turn| turn.id == id) else {
            return Ok(None);
        };
        if turn.before.is_none() {
            // A synchronous finish must leave a pending baseline in place.
            if turn.error.is_none() {
                return Err("The starting workspace checkpoint is not ready.".into());
            }
            save_finished(&self.session_dir(session_id), review)?;
            return Ok(None);
        }
        Ok(Some(review))
    }

    pub(super) fn has_turn_review(&self, session_id: &str, cwd: &str) -> Result<bool, String> {
        Ok(self.matching_turn_review(session_id, cwd)?.is_some())
    }

    pub(super) fn capture_turn_paths(
        &self,
        session_id: &str,
        cwd: &str,
        paths: &[String],
    ) -> Result<bool, String> {
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(false);
        };
        let Some(active) = review.active.as_mut() else {
            // Late tool events must not change the last completed turn.
            return Ok(true);
        };
        let workspace = project_root(cwd)?;
        let mut dirty = false;
        for path in paths {
            if let Ok(relative) = resolve_edit_path(&workspace, Path::new(&review.cwd), path) {
                dirty |= active.edited.insert(relative);
            }
        }
        if dirty {
            write_review(&self.session_dir(session_id), &review)?;
        }
        Ok(true)
    }

    /// Repair the interrupted-turn state left by versions that replaced its
    /// baseline on Continue. Only transcript-confirmed edits can be recovered.
    pub(super) fn recover_orphaned_turn(
        &self,
        session_id: &str,
        cwd: &str,
        paths: &[String],
    ) -> Result<(), String> {
        if paths.is_empty() {
            return Ok(());
        }
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(());
        };
        if review.active.is_some() {
            return Ok(());
        }
        let turn = completed_turn(&review)?;
        let root = Path::new(&review.cwd);
        if !turn.edited.is_empty() || !changes(root, turn)?.is_empty() {
            return Ok(());
        }
        let workspace = project_root(cwd)?;
        let edited: BTreeSet<_> = paths
            .iter()
            .filter_map(|path| resolve_edit_path(&workspace, root, path).ok())
            .collect();
        if edited.is_empty() {
            return Ok(());
        }
        let prefix = format!("refs/monocode/checkpoints/{session_id}/");
        let refs = run_git(
            root,
            &[
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname) %(objectname)",
                &prefix,
            ],
        )?;
        let refs: Vec<_> = String::from_utf8_lossy(&refs)
            .lines()
            .filter_map(|line| {
                line.split_once(' ')
                    .map(|(name, oid)| (name.to_string(), oid.to_string()))
            })
            .collect();
        let names: HashSet<_> = refs.iter().map(|(name, _)| name.as_str()).collect();
        let dir = self.session_dir(session_id);
        for (reference, before) in &refs {
            let Some(id) = reference
                .strip_prefix(&prefix)
                .and_then(|name| name.strip_suffix("/before"))
            else {
                continue;
            };
            if id == turn.id
                || names.contains(turn_ref(session_id, id, "after").as_str())
                || dir.join("turns").join(format!("{id}.json")).exists()
            {
                continue;
            }
            validate_id(id, "turn")?;
            let mut recovered = turn.clone();
            recovered.before = Some(before.clone());
            recovered.edited = edited.clone();
            // The orphan lost its original HEAD and overlap metadata. Review
            // remains available, but recovery must never make Undo available.
            recovered.head = None;
            recovered.shared = true;
            if !changes(root, &recovered)?
                .iter()
                .any(|change| edited.contains(&change.relative))
            {
                continue;
            }
            let mut archived = recovered.clone();
            archived.id = id.into();
            for saved in [archived, recovered.clone()] {
                write_json(
                    &dir.join("turns").join(format!("{}.json", saved.id)),
                    &SavedTurn {
                        cwd: review.cwd.clone(),
                        repo: review.repo.clone(),
                        turn: saved,
                        stats: None,
                    },
                )?;
            }
            review.latest = Some(recovered);
            return write_review(&dir, &review);
        }
        Ok(())
    }

    fn matching_turn_review(
        &self,
        session_id: &str,
        cwd: &str,
    ) -> Result<Option<TurnReview>, String> {
        let Some(review) = read_review(&self.session_dir(session_id))? else {
            return Ok(None);
        };
        let root = std::fs::canonicalize(project_root(cwd)?).map_err(|e| e.to_string())?;
        Ok((review.cwd == path_to_js(&root)).then_some(review))
    }

    pub(super) fn active_turns(
        &self,
        root: &Path,
        except: &str,
    ) -> Result<Vec<(PathBuf, TurnReview)>, String> {
        let root = review_comparison_path(root);
        let mut active = Vec::new();
        if !self.root.exists() {
            return Ok(active);
        }
        for entry in std::fs::read_dir(&self.root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_name() == except {
                continue;
            }
            if let Some(review) = read_review(&entry.path())? {
                let other = review_comparison_path(Path::new(&review.cwd));
                if review.active.is_some() && (root.starts_with(&other) || other.starts_with(&root))
                {
                    active.push((entry.path(), review));
                }
            }
        }
        Ok(active)
    }

    pub(super) fn turn_status(
        &self,
        session_id: &str,
        cwd: &str,
    ) -> Result<Option<CheckpointStatus>, String> {
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let turn = completed_turn(&review)?;
        let root = PathBuf::from(&review.cwd);
        let head = run_git(&root, &["rev-parse", "--verify", "HEAD"])
            .ok()
            .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string());
        let recorded = changes(&root, turn)?;
        let resolved = resolved_turn_paths(&root, turn, &recorded, head.as_deref())?;
        if !resolved.is_empty() {
            // Dismiss accepted work durably so later edits cannot resurrect
            // this turn's card. Its saved snapshots remain available to review.
            review.latest.as_mut().unwrap().dismissed.extend(resolved);
            write_review(&self.session_dir(session_id), &review)?;
        }
        let turn = completed_turn(&review)?;
        let can_restore =
            !turn.shared && head == turn.head && self.active_turns(&root, session_id)?.is_empty();
        let files = recorded
            .into_iter()
            .filter(|change| !turn.dismissed.contains(&change.relative))
            .filter(|change| !turn.shared || turn.edited.contains(&change.relative))
            .map(|change| {
                let undoable = can_restore && restorable(&root, &change);
                CheckpointFile {
                    path: path_to_js(&root.join(&change.relative)),
                    relative: change.relative,
                    status: change.status,
                    additions: change.additions,
                    deletions: change.deletions,
                    exact: true,
                    undoable,
                }
            })
            .collect();
        Ok(Some(CheckpointStatus { files }))
    }

    pub(super) fn turn_file_diff(
        &self,
        session_id: &str,
        cwd: &str,
        relative: &str,
    ) -> Result<Option<CheckpointFileDiff>, String> {
        let Some(review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let turn = completed_turn(&review)?;
        let root = Path::new(&review.cwd);
        let relative = resolve_turn_path(relative)?;
        let change = changes(root, turn)?
            .into_iter()
            .find(|change| change.relative == relative)
            .ok_or("This file did not change during the recorded turn")?;
        let original = read_blob(root, change.before.as_ref())?;
        let current = read_blob(root, change.after.as_ref())?;
        let too_large =
            matches!(original, FileState::Skipped) || matches!(current, FileState::Skipped);
        let binary = state_is_binary(&original) || state_is_binary(&current);
        let (original, current) = if too_large || binary {
            (String::new(), String::new())
        } else {
            (state_text(original), state_text(current))
        };
        Ok(Some(CheckpointFileDiff {
            path: path_to_js(&root.join(&relative)),
            relative,
            status: change.status,
            original,
            current,
            binary,
            too_large,
        }))
    }

    pub(super) fn keep_turn(
        &self,
        session_id: &str,
        cwd: &str,
        relative: Option<&str>,
    ) -> Result<Option<CheckpointStatus>, String> {
        let Some(mut review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let recorded = completed_turn(&review)?;
        let root = Path::new(&review.cwd);
        let dismissed = match relative {
            Some(relative) => vec![resolve_turn_path(relative)?],
            None => changes(root, recorded)?
                .into_iter()
                .map(|change| change.relative)
                .collect(),
        };
        review.latest.as_mut().unwrap().dismissed.extend(dismissed);
        write_review(&self.session_dir(session_id), &review)?;
        self.turn_status(session_id, cwd)
    }

    pub(super) fn undo_turn(
        &self,
        session_id: &str,
        cwd: &str,
        relative: Option<&str>,
    ) -> Result<Option<CheckpointStatus>, String> {
        let Some(review) = self.matching_turn_review(session_id, cwd)? else {
            return Ok(None);
        };
        let status = self.turn_status(session_id, cwd)?.unwrap();
        let root = Path::new(&review.cwd);
        let relative = relative.map(resolve_turn_path).transpose()?;
        let selected: Vec<_> = status
            .files
            .iter()
            .filter(|file| {
                relative
                    .as_ref()
                    .is_none_or(|relative| *relative == file.relative)
            })
            .collect();
        if selected.iter().any(|file| !file.undoable) {
            return Err("Cannot safely undo this turn: the workspace was shared, the branch moved, or a recorded file changed afterward".into());
        }
        let turn = completed_turn(&review)?;
        let selected: HashSet<_> = selected.iter().map(|file| file.relative.as_str()).collect();
        let changes: Vec<_> = changes(root, turn)?
            .into_iter()
            .filter(|change| selected.contains(change.relative.as_str()))
            .collect();
        // Validate all paths again before restoring any, preserving later edits
        // and refusing symlink traversal. The user's Git index is never reset.
        if changes.iter().any(|change| !restorable(root, change)) {
            return Err("Cannot safely undo: a recorded file changed after the checkpoint".into());
        }
        for change in changes {
            if change.before.is_some() {
                run_git(
                    root,
                    &[
                        "restore",
                        "--source",
                        turn.before.as_deref().unwrap(),
                        "--worktree",
                        "--",
                        &change.relative,
                    ],
                )?;
            } else {
                std::fs::remove_file(root.join(&change.relative)).map_err(|e| e.to_string())?;
            }
        }
        self.keep_turn(session_id, cwd, relative.as_deref())
    }

    pub(super) fn forget_turns(&self, session_id: &str) -> Result<(), String> {
        let dir = self.session_dir(session_id);
        let mut repos = BTreeSet::new();
        if let Some(review) = read_review(&dir)? {
            repos.insert(review.repo);
        }
        let history = dir.join("turns");
        if history.exists() {
            for entry in std::fs::read_dir(history).map_err(|e| e.to_string())? {
                let saved: SavedTurn = serde_json::from_slice(
                    &std::fs::read(entry.map_err(|e| e.to_string())?.path())
                        .map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;
                repos.insert(saved.repo);
            }
        }
        let prefix = format!("refs/monocode/checkpoints/{session_id}/");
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
        Ok(())
    }
}

// Linked worktrees share the checkpoint refs despite having different roots.
fn common_git_dir(root: &Path) -> Result<PathBuf, String> {
    let bytes = run_git(root, &["rev-parse", "--git-common-dir"])?;
    let path = String::from_utf8(bytes).map_err(|e| e.to_string())?;
    std::fs::canonicalize(root.join(path.trim_end_matches(['\r', '\n']))).map_err(|e| e.to_string())
}

fn discard_snapshot(
    root: &Path,
    reference: &str,
    oid: &str,
    keep: Option<&str>,
) -> Result<(), String> {
    let result = if let Some(saved) = keep {
        run_git(root, &["update-ref", reference, saved, oid])
    } else {
        run_git(root, &["update-ref", "-d", reference, oid])
    };
    if let Err(error) = result {
        // Continue or Forget may already have put the ref in its final state.
        let current = run_git(root, &["for-each-ref", "--format=%(objectname)", reference])?;
        if String::from_utf8_lossy(&current).trim() != keep.unwrap_or_default() {
            return Err(error);
        }
    }
    Ok(())
}

fn record_snapshot(
    dir: &Path,
    mut review: TurnReview,
    snapshot: Snapshot,
    capture: Result<String, String>,
) -> Result<(), String> {
    let turn = review.active.as_mut().ok_or("Missing active turn")?;
    match (snapshot, capture) {
        (Snapshot::Before, Ok(oid)) => {
            if turn.shared {
                turn.baseline_finished_at = Some(unix_ms()?);
            }
            turn.before = Some(oid);
        }
        (Snapshot::After, Ok(oid)) => turn.after = Some(oid),
        (_, Err(error)) => turn.error = Some(error),
    }
    if matches!(snapshot, Snapshot::After) {
        return save_finished(dir, review);
    }
    let error = turn.error.clone();
    write_review(dir, &review)?;
    error.map_or(Ok(()), Err)
}

fn save_finished(dir: &Path, mut review: TurnReview) -> Result<(), String> {
    let mut turn = review.active.take().ok_or("Missing active turn")?;
    turn.finished_at = Some(unix_ms()?);
    let error = turn.error.clone();
    write_json(
        &dir.join("turns").join(format!("{}.json", turn.id)),
        &SavedTurn {
            cwd: review.cwd.clone(),
            repo: review.repo.clone(),
            turn: turn.clone(),
            stats: None,
        },
    )?;
    review.latest = Some(turn);
    write_review(dir, &review)?;
    error.map_or(Ok(()), Err)
}

pub(super) fn review_comparison_path(path: &Path) -> PathBuf {
    // path_to_js replaces Windows separators, including in canonical verbatim
    // paths. Restore native separators before comparing path components.
    if cfg!(windows) {
        PathBuf::from(path.to_string_lossy().replace('/', "\\"))
    } else {
        path.to_path_buf()
    }
}

fn completed_turn(review: &TurnReview) -> Result<&RecordedTurn, String> {
    let turn = review
        .active
        .as_ref()
        .or(review.latest.as_ref())
        .ok_or("No recorded turn is available")?;
    if let Some(error) = &turn.error {
        return Err(format!("Could not record workspace changes: {error}"));
    }
    if review.active.is_some() {
        return Err("The turn ended without a final workspace checkpoint".into());
    }
    if turn.before.is_none() || turn.after.is_none() {
        return Err("The turn's workspace checkpoints are incomplete".into());
    }
    Ok(turn)
}

fn turn_ref(session: &str, turn: &str, side: &str) -> String {
    format!("refs/monocode/checkpoints/{session}/{turn}/{side}")
}

// Git's NUL-delimited output already contains literal paths. Never trim them
// or interpret rename notation: those characters can be part of a filename.
pub(super) fn resolve_turn_path(relative: &str) -> Result<String, String> {
    if relative.is_empty()
        || relative.contains('\0')
        || Path::new(relative).is_absolute()
        || Path::new(relative)
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
        || relative
            .split('/')
            .any(|part| part.is_empty() || matches!(part, "." | ".." | ".git"))
    {
        return Err("Invalid checkpoint path".into());
    }
    Ok(relative.into())
}

fn resolve_edit_path(workspace: &Path, root: &Path, path: &str) -> Result<String, String> {
    let path = expand_home(path);
    let relative = if path.is_absolute() {
        let relative = path
            .strip_prefix(workspace)
            .or_else(|_| path.strip_prefix(root))
            .map_err(|_| "Path is outside the project")?;
        path_to_js(relative)
    } else {
        path_to_js(&path)
    };
    resolve_turn_path(&relative)
}

fn resolved_turn_paths(
    root: &Path,
    turn: &RecordedTurn,
    recorded: &[Change],
    head: Option<&str>,
) -> Result<Vec<String>, String> {
    let Some(head) = head.filter(|head| Some(*head) != turn.head.as_deref()) else {
        return Ok(Vec::new());
    };
    if recorded
        .iter()
        .all(|change| turn.dismissed.contains(&change.relative))
    {
        return Ok(Vec::new());
    }
    let diff = [
        "diff",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
    ];
    let after = turn.after.as_deref().ok_or("Missing turn result")?;
    let differs_from_result =
        git_paths(root, &[diff.as_slice(), &[after, head, "--", "."]].concat())?;
    let mut pending = git_paths(root, &[diff.as_slice(), &[head, "--", "."]].concat())?;
    pending.extend(git_paths(
        root,
        &[
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            ".",
        ],
    )?);
    // A file is resolved when its recorded result is in HEAD, even if someone
    // edited it again, or when it is clean after a commit that included more edits.
    Ok(recorded
        .iter()
        .filter(|change| {
            !turn.dismissed.contains(&change.relative)
                && (!differs_from_result.contains(&change.relative)
                    || !pending.contains(&change.relative))
        })
        .map(|change| change.relative.clone())
        .collect())
}

fn git_paths(root: &Path, args: &[&str]) -> Result<HashSet<String>, String> {
    run_git(root, args)?
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(|path| String::from_utf8(path.to_vec()).map_err(|e| e.to_string()))
        .collect()
}

fn restorable(root: &Path, change: &Change) -> bool {
    if path_contains_symlink(root, &change.relative)
        || [change.before.as_ref(), change.after.as_ref()]
            .into_iter()
            .flatten()
            .any(|blob| !matches!(blob.mode.as_str(), "100644" | "100755"))
    {
        return false;
    }
    let path = root.join(&change.relative);
    match (&change.after, std::fs::symlink_metadata(&path)) {
        (None, Err(error)) => error.kind() == std::io::ErrorKind::NotFound,
        (Some(after), Ok(meta)) if meta.is_file() => {
            let mode = if file_mode(&path).is_some_and(|mode| mode & 0o111 != 0) {
                "100755"
            } else {
                "100644"
            };
            mode == after.mode
                && run_git(
                    root,
                    &[
                        "hash-object",
                        &format!("--path={}", change.relative),
                        "--",
                        &change.relative,
                    ],
                )
                .is_ok_and(|bytes| String::from_utf8_lossy(&bytes).trim() == after.oid)
        }
        _ => false,
    }
}
