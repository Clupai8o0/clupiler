use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use url::Url;

use super::{read_agent, store};

const URL: &str = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
pub(super) const LOAD_ERROR: &str =
    "Could not load the list of agents. Check your connection and try again.";
const LIMIT: u64 = 2 * 1024 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryAgent {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub website: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub args: Vec<String>,
    pub vars: BTreeMap<String, String>,
    pub installable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip)]
    pub archive: Option<String>,
    #[serde(skip)]
    pub checksum: Option<String>,
    #[serde(skip)]
    pub command: Option<String>,
}

#[derive(Serialize)]
pub struct RegistryList {
    pub at: u64,
    pub agents: Vec<RegistryAgent>,
}

pub(super) fn folder_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(&c))
}

fn clean(value: Option<&Value>, max: usize) -> String {
    let value: String = value
        .and_then(Value::as_str)
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let mut result = String::new();
    let mut length = 0;
    for c in super::trim_name(&value).chars() {
        length += c.len_utf16();
        if length > max {
            break;
        }
        result.push(c);
    }
    super::trim_name(&result).to_owned()
}

fn link(value: Option<&Value>) -> Option<String> {
    let value = value?.as_str()?.trim();
    if value.len() > 2048 || value.chars().any(char::is_control) {
        return None;
    }
    let url = Url::parse(value).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.to_string())
}

pub(super) fn platform() -> String {
    let os = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "aarch64"
    } else {
        "x86_64"
    };
    format!("{os}-{arch}")
}

fn pinned(package: &str, version: &str, kind: &str) -> Option<String> {
    let (name, pin) = if kind == "npx" {
        match package.rsplit_once('@') {
            Some((name, pin)) if !name.is_empty() => (name, pin),
            _ => (package, version),
        }
    } else {
        package
            .split_once("==")
            .or_else(|| package.rsplit_once('@'))
            .unwrap_or((package, version))
    };
    let name_re = if kind == "npx" {
        r"^(?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]*$"
    } else {
        r"^[A-Za-z0-9][A-Za-z0-9._-]*$"
    };
    let version_valid = if kind == "npx" {
        semver(pin)
    } else {
        regex::Regex::new(
            r"(?i)^(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*(?:a[0-9]+|b[0-9]+|rc[0-9]+)?(?:\.post[0-9]+)?(?:\.dev[0-9]+)?(?:\+[a-z0-9]+(?:[._-][a-z0-9]+)*)?$",
        )
        .ok()?
        .is_match(pin)
    };
    if name.len() > 200
        || pin.len() > 80
        || !regex::Regex::new(name_re).ok()?.is_match(name)
        || !version_valid
    {
        return None;
    }
    Some(format!(
        "{name}{}{pin}",
        if kind == "npx" { "@" } else { "==" }
    ))
}

fn semver(value: &str) -> bool {
    let identifiers = |value: &str, prerelease: bool| {
        value.split('.').all(|part| {
            !part.is_empty()
                && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                && !(prerelease
                    && part.len() > 1
                    && part.starts_with('0')
                    && part.bytes().all(|c| c.is_ascii_digit()))
        })
    };
    let (version, metadata) = value
        .split_once('+')
        .map_or((value, None), |(a, b)| (a, Some(b)));
    if metadata.is_some_and(|m| !identifiers(m, false)) {
        return false;
    }
    let (core, prerelease) = version
        .split_once('-')
        .map_or((version, None), |(a, b)| (a, Some(b)));
    if prerelease.is_some_and(|p| !identifiers(p, true)) {
        return false;
    }
    let parts: Vec<_> = core.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| {
            !p.is_empty()
                && p.bytes().all(|c| c.is_ascii_digit())
                && p.parse::<u64>().is_ok_and(|n| n <= 9_007_199_254_740_991)
                && (p.len() == 1 || !p.starts_with('0'))
        })
}

fn candidate(entry: &Value, kind: &str, dist: Option<&Value>) -> Option<RegistryAgent> {
    let id = entry["id"].as_str()?;
    let version = entry["version"].as_str()?;
    let name = clean(entry.get("name"), 60);
    if !folder_name(id) || !folder_name(version) || name.is_empty() {
        return None;
    }
    let mut agent = RegistryAgent {
        id: id.into(),
        version: version.into(),
        name,
        description: clean(entry.get("description"), 300),
        website: link(entry.get("website")),
        repository: link(entry.get("repository")),
        license: entry
            .get("license")
            .map(|v| clean(Some(v), 100))
            .filter(|s| !s.is_empty()),
        kind: kind.into(),
        package: None,
        args: Vec::new(),
        vars: BTreeMap::new(),
        installable: true,
        reason: None,
        archive: None,
        checksum: None,
        command: None,
    };
    let mut reason = None;
    if let Some(dist) = dist {
        let input = json!({"id":"acp-registry","name":"Registry","command":"program","args":dist.get("args").cloned().unwrap_or(json!([])),
            "env":[],"vars":dist.get("env").cloned().unwrap_or(json!({}))});
        match read_agent(&input) {
            Ok(checked) => {
                agent.args = checked.args;
                agent.vars = checked.vars;
                let prefix = if kind == "npx" {
                    2
                } else if kind == "uvx" {
                    1
                } else {
                    0
                };
                if agent.args.len() + prefix > 40 {
                    reason = Some("This agent's command has too many arguments");
                }
            }
            Err(_) => reason = Some("This agent's arguments or settings can't be used"),
        }
        if kind == "binary" {
            agent.archive = link(dist.get("archive")).filter(|s| s.starts_with("https://"));
            agent.command = dist["cmd"]
                .as_str()
                .filter(|s| super::install::relative_path(s).is_ok())
                .map(str::to_owned);
            agent.checksum = dist["sha256"]
                .as_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
                .map(str::to_ascii_lowercase);
            if agent.checksum.is_none() {
                reason = reason.or(Some("This download has no checksum"));
            }
            if agent.archive.is_none() || agent.command.is_none() {
                reason = reason.or(Some("This agent's download can't be used"));
            }
        } else {
            agent.package = dist["package"]
                .as_str()
                .and_then(|p| pinned(p, version, kind));
            if agent.package.is_none() {
                reason = reason.or(Some("This package needs an exact version"));
            }
        }
    } else {
        reason = Some("There is no build for this computer");
    }
    agent.installable = reason.is_none();
    agent.reason = reason.map(str::to_owned);
    Some(agent)
}

pub(super) fn parse(bytes: &[u8], platform: &str) -> Result<Vec<RegistryAgent>, String> {
    let root: Value = serde_json::from_slice(bytes).map_err(|_| LOAD_ERROR)?;
    let entries = root["agents"].as_array().ok_or(LOAD_ERROR)?;
    let mut seen = HashSet::new();
    Ok(entries
        .iter()
        .filter_map(|entry| {
            let dist = entry.get("distribution")?.as_object()?;
            let mut choices = Vec::new();
            if let Some(binary) = dist.get("binary") {
                choices.push(candidate(entry, "binary", binary.get(platform))?);
            }
            for kind in ["npx", "uvx"] {
                if let Some(value) = dist.get(kind) {
                    choices.push(candidate(entry, kind, Some(value))?);
                }
            }
            let mut agent = choices
                .iter()
                .find(|a| a.installable)
                .cloned()
                .or_else(|| choices.into_iter().next())?;
            let forbidden = |value: &Value| {
                value
                    .get("env")
                    .and_then(Value::as_object)
                    .is_some_and(|env| env.keys().any(|key| !super::env_allowed(key)))
            };
            if ["npx", "uvx"]
                .iter()
                .any(|kind| dist.get(*kind).is_some_and(forbidden))
                || dist
                    .get("binary")
                    .and_then(Value::as_object)
                    .is_some_and(|builds| builds.values().any(forbidden))
            {
                agent.installable = false;
                agent.reason = Some("One of this agent's settings can't be used".into());
            }
            seen.insert(agent.id.clone()).then_some(agent)
        })
        .collect())
}

pub(super) fn request(
    url: &str,
    timeout: Duration,
    same_host: bool,
) -> Result<ureq::Response, String> {
    let mut current = Url::parse(url).map_err(|_| LOAD_ERROR)?;
    let host = current.host_str().ok_or(LOAD_ERROR)?.to_owned();
    let deadline = std::time::Instant::now() + timeout;
    for _ in 0..6 {
        if current.scheme() != "https"
            || !current.username().is_empty()
            || current.password().is_some()
            || (same_host && current.host_str() != Some(host.as_str()))
        {
            return Err(LOAD_ERROR.into());
        }
        let remaining = deadline
            .checked_duration_since(std::time::Instant::now())
            .ok_or(LOAD_ERROR)?;
        let client = ureq::AgentBuilder::new()
            .https_only(true)
            .redirects(0)
            .timeout_connect(remaining.min(Duration::from_secs(10)))
            .timeout(remaining)
            .timeout_read(remaining.min(Duration::from_secs(10)))
            .build();
        let response = client
            .get(current.as_str())
            .set("User-Agent", "clupiler")
            .set("Accept-Encoding", "identity")
            .call()
            .map_err(|_| LOAD_ERROR)?;
        if [301, 302, 303, 307, 308].contains(&response.status()) {
            current = current
                .join(response.header("Location").ok_or(LOAD_ERROR)?)
                .map_err(|_| LOAD_ERROR)?;
            continue;
        }
        if response.status() != 200 {
            return Err(LOAD_ERROR.into());
        }
        return Ok(response);
    }
    Err(LOAD_ERROR.into())
}

fn cached(dir: &Path) -> Option<(u64, Vec<u8>)> {
    let path = dir.join("agents-registry.json");
    let (bytes, metadata) = store::read_private(&path, LIMIT).ok()??;
    let at = metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis() as u64;
    if parse(&bytes, &platform()).is_err() {
        return None;
    }
    Some((at, bytes))
}

pub(super) fn list(dir: &Path, force: bool) -> Result<RegistryList, String> {
    list_with(dir, force, || {
        let response = request(URL, Duration::from_secs(10), true)?;
        let mut bytes = Vec::new();
        response
            .into_reader()
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| LOAD_ERROR)?;
        if bytes.len() as u64 > LIMIT {
            return Err(LOAD_ERROR.into());
        }
        Ok(bytes)
    })
}

pub(super) fn list_with(
    dir: &Path,
    force: bool,
    fetch: impl FnOnce() -> Result<Vec<u8>, String>,
) -> Result<RegistryList, String> {
    let old = cached(dir);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| LOAD_ERROR)?
        .as_millis() as u64;
    if !force {
        if let Some((at, bytes)) = &old {
            if now.saturating_sub(*at) < 24 * 60 * 60 * 1000 {
                return Ok(RegistryList {
                    at: *at,
                    agents: parse(bytes, &platform())?,
                });
            }
        }
    }
    if let Ok(bytes) = fetch() {
        if let Ok(agents) = parse(&bytes, &platform()) {
            store::atomic_write(&dir.join("agents-registry.json"), &bytes)
                .map_err(|_| LOAD_ERROR)?;
            let at = cached(dir).map(|(at, _)| at).unwrap_or(now);
            return Ok(RegistryList { at, agents });
        }
    }
    let (at, bytes) = old.ok_or(LOAD_ERROR)?;
    Ok(RegistryList {
        at,
        agents: parse(&bytes, &platform())?,
    })
}

pub(super) fn own_entry(dir: &Path, id: &str) -> Result<RegistryAgent, String> {
    // Installation always reads our cached raw copy, never request-supplied URLs.
    let (_, bytes) = cached(dir).ok_or(LOAD_ERROR)?;
    parse(&bytes, &platform())?
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "This agent is no longer in the list. Refresh it and try again.".into())
}
