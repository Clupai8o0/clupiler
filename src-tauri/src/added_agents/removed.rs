use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

pub(super) struct PendingRemoval {
    original: PathBuf,
    pending: PathBuf,
    marker: PathBuf,
    committed: bool,
}

impl PendingRemoval {
    pub(super) fn stage(folder: &Path, registry_id: &str, agent_id: &str) -> Result<Self, String> {
        let parent = folder
            .parent()
            .ok_or("Could not remove the installed agent's folder")?;
        let name = format!(".remove-{}", uuid::Uuid::new_v4());
        let removal = Self {
            original: folder.into(),
            pending: parent.join(&name),
            marker: parent.join(format!("{name}.json")),
            committed: false,
        };
        let record = json!({"version":1,"pending":name,"registryId":registry_id,"agentId":agent_id,"committed":false});
        super::store::atomic_write(
            &removal.marker,
            &serde_json::to_vec(&record)
                .map_err(|_| "Could not remove the installed agent's folder")?,
        )?;
        fs::rename(&removal.original, &removal.pending)
            .map_err(|_| "Could not remove the installed agent's folder")?;
        Ok(removal)
    }

    pub(super) fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for PendingRemoval {
    fn drop(&mut self) {
        if !self.committed {
            if self.pending.exists()
                && (self.original.symlink_metadata().is_ok()
                    || fs::rename(&self.pending, &self.original).is_err())
            {
                return;
            }
            let _ = fs::remove_file(&self.marker);
        }
    }
}

pub(super) fn cleanup(
    dir: &Path,
    delete: &impl Fn(&Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let Ok(list) = super::store::load(dir) else {
        return Ok(());
    };
    let Ok(base) = dir.canonicalize() else {
        return Ok(());
    };
    let root = base.join("agents");
    if root.canonicalize().ok().as_ref() != Some(&root) {
        return Ok(());
    }
    let Ok(files) = fs::read_dir(&root) else {
        return Ok(());
    };
    for file in files {
        let file = file.map_err(|_| "Could not finish removing the agent")?;
        let name = file.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        let Some(uuid) = stem.strip_prefix(".remove-") else {
            continue;
        };
        if uuid::Uuid::parse_str(uuid).is_err() {
            continue;
        }
        let Some((bytes, _)) = super::store::read_private(&file.path(), 4096)
            .ok()
            .flatten()
        else {
            continue;
        };
        let Ok(mut record) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let Some(id) = record["registryId"]
            .as_str()
            .filter(|s| super::registry::folder_name(s))
        else {
            continue;
        };
        let Some(agent) = record["agentId"]
            .as_str()
            .filter(|s| super::is_added_harness(s))
        else {
            continue;
        };
        if record["version"].as_u64() != Some(1) || record["pending"].as_str() != Some(stem) {
            continue;
        }
        let pending = root.join(stem);
        let original = root.join(id);
        let meta = match pending.symlink_metadata() {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let _ = fs::remove_file(file.path());
                continue;
            }
            Err(_) => continue,
        };
        if !meta.is_dir()
            || meta.is_symlink()
            || pending.canonicalize().ok().as_ref() != Some(&pending)
        {
            continue;
        }
        let still_approved = list.iter().any(|a| {
            a.id == agent
                || a.registry.as_ref().is_some_and(|r| r.id == id)
                || crate::fs::expand_home(&a.command).starts_with(&original)
        });
        let pending_approved = list.iter().any(|a| {
            super::store::references_path(a, &pending)
                || super::resolve(&a.command)
                    .and_then(|p| p.canonicalize().ok())
                    .is_some_and(|p| p.starts_with(&pending))
        });
        if pending_approved {
            continue;
        }
        if still_approved && record["committed"] != true {
            if original
                .symlink_metadata()
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                && fs::rename(&pending, &original).is_ok()
            {
                let _ = fs::remove_file(file.path());
            }
        } else {
            if record["committed"] != true {
                record["committed"] = json!(true);
                super::store::atomic_write(
                    &file.path(),
                    &serde_json::to_vec(&record)
                        .map_err(|_| "Could not finish removing the agent")?,
                )?;
            }
            if delete(&pending).is_ok() {
                let _ = fs::remove_file(file.path());
            }
        }
    }
    Ok(())
}
