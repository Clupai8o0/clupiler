#[cfg(windows)]
use super::install::EXPANDED_LIMIT;
use super::install::UNPACK_ERROR;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};

pub(super) fn checked_link(path: &Path, link: &str, symlink: bool) -> Result<PathBuf, String> {
    if link.is_empty()
        || link.len() > 4096
        || link.split(['/', '\\']).count() > 128
        || link.starts_with(['/', '\\'])
        || link.contains(':')
        || link.chars().any(char::is_control)
    {
        return Err(UNPACK_ERROR.into());
    }
    let target = PathBuf::from(link.replace('\\', "/"));
    link_destination(path, &target, symlink)?;
    Ok(target)
}

fn link_destination(path: &Path, target: &Path, symlink: bool) -> Result<PathBuf, String> {
    let mut resolved = if symlink {
        path.parent().unwrap_or(Path::new("")).to_owned()
    } else {
        PathBuf::new()
    };
    for part in target.components() {
        match part {
            std::path::Component::Normal(name) => resolved.push(name),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir if resolved.pop() => {}
            _ => return Err(UNPACK_ERROR.into()),
        }
    }
    Ok(resolved)
}

pub(super) fn unpack_links(
    tree: &Path,
    links: Vec<(PathBuf, PathBuf, bool)>,
    mut size: u64,
) -> Result<(), String> {
    let root = tree.canonicalize().map_err(|_| UNPACK_ERROR)?;
    let mut index = HashMap::new();
    for (i, (path, _, _)) in links.iter().enumerate() {
        let path: PathBuf = path
            .components()
            .filter(|c| !matches!(c, std::path::Component::CurDir))
            .collect();
        if index.insert(path, i).is_some() {
            return Err(UNPACK_ERROR.into());
        }
    }
    let mut waiting = vec![0usize; links.len()];
    let mut dependents = vec![Vec::new(); links.len()];
    for (i, (path, target, symlink)) in links.iter().enumerate() {
        let parent = path.parent().unwrap_or(Path::new(""));
        let target = if *symlink {
            parent.join(target)
        } else {
            target.clone()
        };
        let mut dependencies = HashSet::new();
        for source in [parent, &target] {
            let mut prefix = PathBuf::new();
            for part in source.components() {
                match part {
                    std::path::Component::Normal(name) => prefix.push(name),
                    std::path::Component::ParentDir => {
                        prefix.pop();
                    }
                    _ => {}
                }
                if let Some(&dependency) = index.get(&prefix) {
                    dependencies.insert(dependency);
                }
            }
        }
        waiting[i] = dependencies.len();
        for dependency in dependencies {
            dependents[dependency].push(i);
        }
    }
    let mut ready: VecDeque<_> = waiting
        .iter()
        .enumerate()
        .filter_map(|(i, n)| (*n == 0).then_some(i))
        .collect();
    let mut pending: Vec<_> = links.into_iter().map(Some).collect();
    let mut completed = 0;
    while let Some(i) = ready.pop_front() {
        let (path, target, symlink) = pending[i].take().ok_or(UNPACK_ERROR)?;
        create_link(&root, &path, &target, symlink, &mut size)?;
        completed += 1;
        for &next in &dependents[i] {
            waiting[next] -= 1;
            if waiting[next] == 0 {
                ready.push_back(next);
            }
        }
    }
    if completed != pending.len() {
        return Err(UNPACK_ERROR.into());
    }
    Ok(())
}

fn create_link(
    root: &Path,
    path: &Path,
    target: &Path,
    symlink: bool,
    size: &mut u64,
) -> Result<(), String> {
    let logical = root
        .join(link_destination(path, target, symlink)?)
        .canonicalize()
        .map_err(|_| UNPACK_ERROR)?;
    let path = root.join(path);
    fs::create_dir_all(path.parent().ok_or(UNPACK_ERROR)?).map_err(|_| UNPACK_ERROR)?;
    let resolved = if symlink {
        path.parent().unwrap().join(target)
    } else {
        root.join(target)
    };
    let resolved = resolved.canonicalize().map_err(|_| UNPACK_ERROR)?;
    if !resolved.starts_with(root) || resolved != logical {
        return Err(UNPACK_ERROR.into());
    }
    if symlink {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, &path).map_err(|_| UNPACK_ERROR)?;
        #[cfg(windows)]
        {
            if !resolved.is_file() {
                return Err(UNPACK_ERROR.into());
            }
            *size = size
                .checked_add(fs::metadata(&resolved).map_err(|_| UNPACK_ERROR)?.len())
                .ok_or(UNPACK_ERROR)?;
            if *size > EXPANDED_LIMIT {
                return Err(UNPACK_ERROR.into());
            }
            fs::copy(resolved, path).map_err(|_| UNPACK_ERROR)?;
        }
    } else {
        fs::hard_link(resolved, path).map_err(|_| UNPACK_ERROR)?;
    }
    #[cfg(not(windows))]
    let _ = size;
    Ok(())
}
