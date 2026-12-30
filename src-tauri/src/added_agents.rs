use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

mod archive;
mod children;
mod install;
mod links;
mod redact;
mod registry;
mod removed;
mod store;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_archive;
#[cfg(test)]
mod tests_install;
#[cfg(test)]
mod tests_store;
#[cfg(windows)]
mod windows;

pub(crate) use children::{reap as reap_children, remember as remember_child};
pub use install::InstalledAgent;
pub(crate) use redact::Redactor;
pub use registry::RegistryList;

const UNKNOWN: &str = "This agent isn't on this computer's list. Add it in Settings → More agents.";
pub(crate) const NOT_INSTALLED: &str =
    "This agent isn't installed. Check its command in Settings → More agents.";
const MAX_AGENTS: usize = 50;

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AddedAgent {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub vars: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registry: Option<RegistrySource>,
}

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
pub struct RegistrySource {
    pub id: String,
    pub version: String,
}

pub(crate) fn is_added_harness(id: &str) -> bool {
    let Some(slug) = id.strip_prefix("acp-") else {
        return false;
    };
    !slug.is_empty()
        && slug.len() <= 48
        && slug
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        && slug.as_bytes()[0].is_ascii_alphanumeric()
        && slug.as_bytes()[slug.len() - 1].is_ascii_alphanumeric()
}

pub(crate) fn env_allowed(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 100
        || !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        || !bytes
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || *c == b'_')
    {
        return false;
    }
    let upper = name.to_ascii_uppercase();
    !["MONOCODE_", "CLUPILER_", "DYLD_", "LD_"]
        .iter()
        .any(|p| upper.starts_with(p))
        && !["OP_SERVICE_ACCOUNT_TOKEN", "NODE_OPTIONS"].contains(&upper.as_str())
}

fn text(value: &Value, max: usize) -> Option<&str> {
    value.as_str().filter(|s| {
        s.encode_utf16().count() <= max && !s.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
    })
}

fn command_valid(command: &str) -> bool {
    let bytes = command.as_bytes();
    command.starts_with(['/', '\\'])
        || command.starts_with("~/")
        || command.starts_with("~\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && b"/\\".contains(&bytes[2]))
        || (!bytes.is_empty()
            && (bytes[0].is_ascii_alphanumeric() || bytes[0] == b'_')
            && bytes
                .iter()
                .all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(c)))
}

fn trim_name(value: &str) -> &str {
    value.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
        | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

// Validate before deserializing so every caller gets the same sentences as the form.
pub(crate) fn read_agent(value: &Value) -> Result<AddedAgent, String> {
    let id = value["id"]
        .as_str()
        .filter(|id| is_added_harness(id))
        .ok_or("This agent has no usable id")?;
    let name = text(&value["name"], 60)
        .filter(|s| !trim_name(s).is_empty())
        .ok_or("Give the agent a name of up to 60 characters")?;
    let command = text(&value["command"], 1024)
        .filter(|s| command_valid(s))
        .ok_or("The command must be a full path or a program's name")?;
    let args = strings(&value["args"], 40, 1000)
        .ok_or("The command has too many or unreadable arguments")?;
    let env = value["env"]
        .as_array()
        .filter(|a| a.len() <= 20)
        .filter(|a| a.iter().all(|v| v.as_str().is_some_and(env_allowed)))
        .ok_or("One of the environment variable names can't be used")?;
    let mut names = Vec::new();
    for name in env {
        let name = name.as_str().unwrap().to_owned();
        if !names.contains(&name) {
            names.push(name);
        }
    }
    // JavaScript Object.entries also accepts arrays.
    let fixed: Vec<(String, &Value)> = match value.get("vars") {
        None => Vec::new(),
        Some(Value::Object(map)) => map.iter().map(|(k, v)| (k.clone(), v)).collect(),
        Some(Value::Array(items)) => items
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v))
            .collect(),
        _ => return Err("One of the agent's settings can't be used".into()),
    };
    if fixed.len() > 20
        || !fixed
            .iter()
            .all(|(k, v)| env_allowed(k) && text(v, 500).is_some())
    {
        return Err("One of the agent's settings can't be used".into());
    }
    let registry = match value.get("registry") {
        None => None,
        Some(source) => Some(RegistrySource {
            id: text(&source["id"], 80)
                .ok_or("This agent's registry entry is unreadable")?
                .into(),
            version: text(&source["version"], 80)
                .ok_or("This agent's registry entry is unreadable")?
                .into(),
        }),
    };
    Ok(AddedAgent {
        id: id.into(),
        name: trim_name(name).into(),
        command: command.into(),
        args,
        env: names,
        vars: fixed
            .into_iter()
            .map(|(k, v)| (k, v.as_str().unwrap().to_owned()))
            .collect(),
        registry,
    })
}

fn strings(value: &Value, count: usize, max: usize) -> Option<Vec<String>> {
    let list = value.as_array().filter(|a| a.len() <= count)?;
    list.iter()
        .map(|v| text(v, max).map(str::to_owned))
        .collect()
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|_| "Could not find the agents folder".into())
}

pub(crate) fn approved(app: &AppHandle, id: &str) -> Result<AddedAgent, String> {
    store::load(&data_dir(app)?)?
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| UNKNOWN.into())
}

pub(crate) fn while_approved<T>(
    app: &AppHandle,
    expected: &AddedAgent,
    launch: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let dir = data_dir(app)?;
    while_approved_at(&dir, expected, launch)
}

fn while_approved_at<T>(
    dir: &Path,
    expected: &AddedAgent,
    launch: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let _lock = store::lock(dir)?;
    let agent = store::load(dir)?
        .into_iter()
        .find(|a| a.id == expected.id)
        .ok_or(UNKNOWN)?;
    if &agent != expected {
        return Err("This agent changed while it was starting. Try again.".into());
    }
    launch()
}

pub(crate) fn resolve(command: &str) -> Option<PathBuf> {
    resolve_from(command, crate::harness::smoke_agent_dir(), || {
        crate::harness::resolve_gui_binary(command)
    })
}

fn resolve_from(
    command: &str,
    smoke: Option<Option<PathBuf>>,
    search: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    if !command_valid(command) {
        return None;
    }
    let full = command.contains(['/', '\\']);
    let path = if full {
        crate::fs::expand_home(command)
    } else {
        match &smoke {
            Some(Some(dir)) => crate::harness::existing_binary(dir.join(command))?,
            Some(None) => return None,
            None => search()?,
        }
    };
    let path = crate::harness::existing_binary(path)?;
    if !path.is_absolute() {
        return None;
    }
    let canonical = path.canonicalize().ok()?;
    match smoke {
        Some(Some(dir)) if !canonical.starts_with(dir.canonicalize().ok()?) => None,
        Some(None) => None,
        _ => Some(path),
    }
}

const SAFE_ENV: [&str; 33] = [
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "PATH",
    "LANG",
    "LANGUAGE",
    "TZ",
    "TMPDIR",
    "TERM",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    // By name: a key can be called LC_SOMETHING too.
    "LC_ALL",
    "LC_COLLATE",
    "LC_CTYPE",
    "LC_MESSAGES",
    "LC_MONETARY",
    "LC_NUMERIC",
    "LC_TIME",
];
const WINDOWS_ENV: [&str; 16] = [
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "TEMP",
    "TMP",
    "COMSPEC",
    "USERNAME",
];

pub(crate) fn environment(
    agent: &AddedAgent,
    source: &HashMap<OsString, OsString>,
    path: &str,
    windows: bool,
) -> HashMap<OsString, OsString> {
    let normalize = |key: &std::ffi::OsStr| -> OsString {
        if windows {
            key.to_string_lossy().to_ascii_uppercase().into()
        } else {
            key.to_owned()
        }
    };
    let source: HashMap<OsString, OsString> = source
        .iter()
        .map(|(k, v)| (normalize(k), v.clone()))
        .collect();
    let mut result: HashMap<OsString, OsString> = source
        .iter()
        .filter(|(key, _)| {
            let key = key.to_string_lossy();
            SAFE_ENV.contains(&key.as_ref())
                || (windows && WINDOWS_ENV.contains(&key.to_ascii_uppercase().as_str()))
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    if windows {
        result.retain(|key, _| !key.to_string_lossy().eq_ignore_ascii_case("PATH"));
    }
    result.insert("PATH".into(), path.into());
    for key in &agent.env {
        if env_allowed(key) {
            let key = normalize(std::ffi::OsStr::new(key));
            if let Some(value) = source.get(&key) {
                result.insert(key, value.clone());
            }
        }
    }
    for (key, value) in &agent.vars {
        if env_allowed(key) {
            result.insert(normalize(std::ffi::OsStr::new(key)), value.into());
        }
    }
    result.retain(|key, _| {
        let upper = key.to_string_lossy().to_ascii_uppercase();
        !upper.starts_with("MONOCODE_")
            && !upper.starts_with("CLUPILER_")
            && upper != "SSH_AUTH_SOCK"
    });
    result
}

/// Adds what a terminal would have: the home and language a Finder launch leaves
/// out, and the variables this agent was given that only the person's shell sets.
fn fill_missing(
    source: &mut HashMap<OsString, OsString>,
    agent: &AddedAgent,
    fallbacks: Vec<(&'static str, String)>,
    shell: impl Fn(&str) -> Option<String>,
) {
    for (name, value) in fallbacks {
        source.entry(name.into()).or_insert_with(|| value.into());
    }
    for name in &agent.env {
        let blank = source
            .get(std::ffi::OsStr::new(name))
            .is_none_or(|value| value.is_empty());
        if blank && env_allowed(name) && !agent.vars.contains_key(name) {
            if let Some(value) = shell(name) {
                source.insert(name.into(), value.into());
            }
        }
    }
}

pub(crate) fn launch_environment(agent: &AddedAgent) -> HashMap<OsString, OsString> {
    let mut source = std::env::vars_os().collect();
    fill_missing(
        &mut source,
        agent,
        crate::harness::gui_env_fallbacks(),
        crate::harness::login_shell_env,
    );
    environment(
        agent,
        &source,
        &crate::harness::gui_search_path(),
        cfg!(windows),
    )
}

pub(crate) fn prepare(cmd: &mut Command, env: HashMap<OsString, OsString>) {
    cmd.env_clear().envs(env);
    crate::hide_window_console(cmd);
    crate::harness::isolate_process(cmd);
}

#[tauri::command(async)]
pub fn agents_list(app: AppHandle) -> Result<Vec<AddedAgent>, String> {
    store::load(&data_dir(&app)?)
}

#[tauri::command(async)]
pub fn agents_save(app: AppHandle, agent: Value) -> Result<Vec<AddedAgent>, String> {
    store::save(&data_dir(&app)?, read_agent(&agent)?)
}

#[tauri::command(async)]
pub fn agents_remove(app: AppHandle, id: String) -> Result<Vec<AddedAgent>, String> {
    store::remove(&data_dir(&app)?, &id)
}

#[tauri::command(async)]
pub fn agents_check(commands: Vec<String>) -> Result<Vec<Option<String>>, String> {
    if commands.len() > 100 {
        return Err("Check up to 100 programs at a time".into());
    }
    Ok(commands
        .iter()
        .map(|c| resolve(c).map(|p| p.to_string_lossy().into_owned()))
        .collect())
}

#[tauri::command(async)]
pub fn agents_registry(app: AppHandle, force: bool) -> Result<RegistryList, String> {
    registry::list(&data_dir(&app)?, force)
}

#[tauri::command(async)]
pub fn agents_install(app: AppHandle, registry_id: String) -> Result<InstalledAgent, String> {
    install::install(&data_dir(&app)?, &registry_id)
}

#[tauri::command(async)]
pub fn harness_resolve_agent(
    app: AppHandle,
    agent: String,
) -> Result<crate::harness::CursorBinary, String> {
    let agent = approved(&app, &agent)?;
    resolve(&agent.command)
        .map(|p| crate::harness::CursorBinary {
            path: p.to_string_lossy().into_owned(),
        })
        .ok_or_else(|| NOT_INSTALLED.into())
}
