use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use url::Url;

use crate::harness::{assert_loopback, HarnessHttpResponse};

const CONFIG_LIMIT: usize = 1024 * 1024;
const READ_ERROR: &str = "Could not read OpenCode settings";
const WRITE_ERROR: &str = "Could not save OpenCode settings";
static SAVING: Mutex<()> = Mutex::new(());
// A running server can still use a key after it was changed or removed.
static KNOWN_SECRETS: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
const HIDDEN_DETAILS: &str = "OpenCode reported an error. Its details are hidden, because the stored keys could not be checked.";

#[derive(Serialize)]
pub struct OpenCodeConfig {
    json: Option<String>,
    jsonc: Option<String>,
}

#[derive(Serialize)]
pub struct OpenCodeState {
    stamp: String,
    names: BTreeMap<String, String>,
}

#[derive(Serialize)]
pub struct EndpointModels {
    status: u16,
    models: Vec<String>,
}

fn folder(variable: &str, default: &str) -> Result<PathBuf, String> {
    let base = std::env::var_os(variable)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::dirs_home().map(|home| PathBuf::from(home).join(default)))
        .ok_or("Could not locate the OpenCode folder")?;
    Ok(base.join("opencode"))
}

fn config_dir() -> Result<PathBuf, String> {
    folder("XDG_CONFIG_HOME", ".config")
}

#[tauri::command]
pub async fn opencode_config_read() -> Result<OpenCodeConfig, String> {
    tauri::async_runtime::spawn_blocking(|| read_config(&config_dir()?))
        .await
        .map_err(|_| READ_ERROR)?
}

#[tauri::command]
pub async fn opencode_config_write(
    file: String,
    expected: Option<String>,
    text: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_config(&config_dir()?, &file, expected.as_deref(), &text)
    })
    .await
    .map_err(|_| WRITE_ERROR)?
}

#[tauri::command]
pub async fn opencode_state() -> Result<OpenCodeState, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let auth = folder("XDG_DATA_HOME", ".local/share")?.join("auth.json");
        state_at(&auth, &config_dir()?)
    })
    .await
    .map_err(|_| READ_ERROR)?
}

fn read_limited(reader: impl Read, limit: usize) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    reader.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    Ok((bytes.len() <= limit).then_some(bytes))
}

fn config_text(path: &Path) -> Result<Option<String>, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(READ_ERROR.into()),
    };
    let bytes = read_limited(file, CONFIG_LIMIT)
        .map_err(|_| READ_ERROR)?
        .ok_or("OpenCode settings exceed 1 MB")?;
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| READ_ERROR.into())
}

fn read_config(dir: &Path) -> Result<OpenCodeConfig, String> {
    Ok(OpenCodeConfig {
        json: config_text(&dir.join("opencode.json"))?,
        jsonc: config_text(&dir.join("opencode.jsonc"))?,
    })
}

// canonicalize cannot follow a dotfiles link whose target is not created yet.
fn write_target(mut path: PathBuf) -> io::Result<PathBuf> {
    for _ in 0..40 {
        match fs::symlink_metadata(&path) {
            Ok(info) if info.is_symlink() => {
                let target = fs::read_link(&path)?;
                path.pop();
                path.push(target);
            }
            Ok(info) if info.is_file() => return Ok(path),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(path),
            _ => return Err(io::Error::other(WRITE_ERROR)),
        }
    }
    Err(io::Error::other(WRITE_ERROR))
}

fn write_config(
    dir: &Path,
    file: &str,
    expected: Option<&str>,
    text: &str,
) -> Result<bool, String> {
    let name = match file {
        "json" => "opencode.json",
        "jsonc" => "opencode.jsonc",
        _ => return Err("Invalid OpenCode settings file".into()),
    };
    let _saving = SAVING.lock().unwrap_or_else(|error| error.into_inner());
    let path = dir.join(name);
    let target = write_target(path.clone()).map_err(|_| WRITE_ERROR)?;
    if config_text(&target)?.as_deref() != expected {
        return Ok(false);
    }
    if text.len() > CONFIG_LIMIT {
        return Err("OpenCode settings exceed 1 MB".into());
    }
    if !matches!(serde_json::from_str::<Value>(text), Ok(Value::Object(_))) {
        return Err("OpenCode settings must be a JSON object".into());
    }
    save_at(&path, &target, expected, text).map_err(|_| WRITE_ERROR.into())
}

fn save_at(path: &Path, target: &Path, expected: Option<&str>, text: &str) -> io::Result<bool> {
    let parent = target
        .parent()
        .ok_or_else(|| io::Error::other(WRITE_ERROR))?;
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".opencode-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    let permissions = {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        options.mode(0o600);
        match fs::metadata(target) {
            Ok(info) => info.permissions(),
            Err(error) if error.kind() == ErrorKind::NotFound => fs::Permissions::from_mode(0o600),
            Err(error) => return Err(error),
        }
    };
    let mut file = options.open(&temp)?;
    let result = (|| {
        file.write_all(text.as_bytes())?;
        #[cfg(unix)]
        file.set_permissions(permissions)?;
        file.sync_all()?;
        drop(file);
        // OpenCode and external editors do not share our process lock.
        if write_target(path.to_owned())? != target
            || config_text(target).map_err(io::Error::other)?.as_deref() != expected
        {
            return Ok(false);
        }
        fs::rename(&temp, target)?;
        Ok(true)
    })();
    if !matches!(result, Ok(true)) {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn read_optional(path: &Path) -> Result<Vec<u8>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(bytes),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err(READ_ERROR.into()),
    }
}

// Keep the framing and number encoding in sync with host/opencode-store.ts.
fn hash_bytes(hash: &mut Sha256, bytes: &[u8]) {
    hash.update(format!("{}:", bytes.len()));
    hash.update(bytes);
}

fn hash_value(hash: &mut Sha256, value: &Value) {
    match value {
        Value::Object(entries) => {
            hash.update(b"{");
            for (key, item) in entries {
                hash.update(json!(key).to_string());
                hash_value(hash, item);
            }
            hash.update(b"}");
        }
        Value::Array(items) => {
            hash.update(b"[");
            for item in items {
                hash_value(hash, item);
            }
            hash.update(b"]");
        }
        Value::Number(number) => {
            hash.update(b"d");
            hash.update(number.as_f64().unwrap_or_default().to_be_bytes());
        }
        _ => hash.update(value.to_string()),
    }
}

fn hash_auth(hash: &mut Sha256, bytes: &[u8]) {
    let Ok(Value::Object(mut entries)) = serde_json::from_slice(bytes) else {
        hash_bytes(hash, bytes);
        return;
    };
    remember_secrets(auth_secrets(&entries));
    for entry in entries.values_mut() {
        let kind = &entry["type"];
        *entry = match kind.as_str() {
            Some("api") => json!([kind, entry["key"], entry["metadata"]]),
            Some("wellknown") => json!([kind, entry["key"], entry["token"]]),
            // Routine token refreshes must not restart a running server.
            Some("oauth") => json!([kind, entry["accountId"]]),
            _ => json!([kind]),
        };
    }
    let mut auth = Value::Object(entries);
    auth.sort_all_objects();
    hash_value(hash, &auth);
}

fn state_at(auth: &Path, config: &Path) -> Result<OpenCodeState, String> {
    let mut hash = Sha256::new();
    hash_auth(&mut hash, &read_optional(auth)?);
    let mut names = BTreeMap::new();
    for file in ["config.json", "opencode.json", "opencode.jsonc"] {
        let bytes = read_optional(&config.join(file))?;
        hash_bytes(&mut hash, &bytes);
        if file == "config.json" {
            continue;
        }
        let Ok(settings) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        for group in ["provider", "providers"] {
            if let Some(entries) = settings[group].as_object() {
                for (id, entry) in entries {
                    if let Some(name) = entry["name"].as_str() {
                        names.insert(id.clone(), name.to_owned());
                    }
                }
            }
        }
    }
    Ok(OpenCodeState {
        stamp: format!("{:x}", hash.finalize()),
        names,
    })
}

fn get(url: &str, timeout: Duration) -> ureq::Request {
    ureq::AgentBuilder::new()
        .redirects(0)
        .try_proxy_from_env(false)
        .timeout_connect(timeout)
        .timeout(timeout)
        .build()
        .get(url)
}

fn auth_secrets(auth: &serde_json::Map<String, Value>) -> Vec<String> {
    let mut secrets = Vec::new();
    for entry in auth.values() {
        let fields: &[&str] = match entry["type"].as_str() {
            Some("api") => &["key"],
            Some("wellknown") => &["key", "token"],
            Some("oauth") => &["access", "refresh"],
            _ => continue,
        };
        for &field in fields {
            if let Some(value) = entry[field].as_str() {
                secrets.push(value.to_owned());
            }
        }
    }
    secrets
}

fn file_secrets(path: &Path) -> Option<Vec<String>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Some(Vec::new()),
        Err(_) => return None,
    };
    let auth: Value = serde_json::from_slice(&bytes).ok()?;
    Some(auth_secrets(auth.as_object()?))
}

fn local_secrets() -> Option<Vec<String>> {
    let dir = folder("XDG_DATA_HOME", ".local/share").ok()?;
    file_secrets(&dir.join("auth.json"))
}

pub(crate) fn remember_secrets(secrets: impl IntoIterator<Item = String>) {
    KNOWN_SECRETS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .extend(secrets);
}

pub(crate) fn remember_launch_secrets() {
    if let Some(secrets) = local_secrets() {
        remember_secrets(secrets);
    }
}

fn stored_secrets(url: &str, headers: Option<&HashMap<String, String>>) -> Option<Vec<String>> {
    let url = Url::parse(url).ok()?;
    if !url.path().starts_with("/api/") {
        return local_secrets();
    }

    let endpoint = url.join("/api/credential").ok()?;
    let mut request = get(endpoint.as_str(), Duration::from_secs(2));
    if let Some(headers) = headers {
        for (name, value) in headers {
            request = request.set(name, value);
        }
    }
    let response = request.call().ok()?;
    if !(200..300).contains(&response.status()) {
        return None;
    }
    let bytes = read_limited(response.into_reader(), CONFIG_LIMIT).ok()??;
    let reply: Value = serde_json::from_slice(&bytes).ok()?;
    let mut secrets = Vec::new();
    let mut complete = true;
    for item in reply["data"].as_array()? {
        let before = secrets.len();
        for field in ["key", "access", "refresh"] {
            match item["value"].get(field) {
                Some(Value::String(secret)) if !secret.is_empty() => secrets.push(secret.clone()),
                Some(_) => complete = false,
                None => {}
            }
        }
        complete &= secrets.len() != before;
    }
    if !complete {
        remember_secrets(secrets);
        return None;
    }
    Some(secrets)
}

fn mask_string(text: &mut String, needles: &[(String, bool)]) -> bool {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    // A replacement can create a word boundary that wasn't in the original.
    let mut matches = Vec::new();
    for (key, short) in needles {
        let mut search = 0;
        while let Some(offset) = text[search..].find(key) {
            let start = search + offset;
            let end = start + key.len();
            if *short && (text[..start].ends_with(word) || text[end..].starts_with(word)) {
                search = start + key.chars().next().unwrap().len_utf8();
                continue;
            }
            matches.push((start, end));
            search = end;
        }
    }
    if matches.is_empty() {
        return false;
    }
    matches.sort_by_key(|&(start, _)| start);
    let mut masked = String::new();
    let mut from = 0;
    for (start, end) in matches {
        if start >= from {
            masked.push_str(&text[from..start]);
            masked.push_str("[redacted]");
        }
        from = from.max(end);
    }
    masked.push_str(&text[from..]);
    if masked == *text {
        return false;
    }
    *text = masked;
    true
}

fn error_type(fields: &serde_json::Map<String, Value>) -> bool {
    matches!(fields.get("type").and_then(Value::as_str), Some("error" | "retry"))
}

fn carries_error(value: &Value) -> bool {
    match value {
        Value::Object(fields) => {
            error_type(fields)
                || matches!(fields.get("error"), Some(Value::Object(_) | Value::String(_)))
                || fields.values().any(carries_error)
        }
        Value::Array(items) => items.iter().any(carries_error),
        _ => false,
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Hide {
    Nothing,
    Errors,
    All,
}

fn mask_json(value: &mut Value, needles: &[(String, bool)], hide: Hide) -> bool {
    let mut changed = false;
    match value {
        Value::Object(fields) => {
            let typed_error = hide == Hide::Errors && error_type(fields);
            for (name, item) in fields {
                if item.is_string() && matches!(
                    name.as_str(),
                    "type" | "subtype" | "role" | "status" | "id" | "uuid" | "providerID"
                        | "modelID" | "model" | "method" | "event" | "kind" | "sessionID"
                        | "session_id" | "sessionId" | "messageID" | "partID" | "tool_use_id"
                        | "parent_tool_use_id" | "ref" | "_tag"
                ) {
                    continue;
                }
                let scope = if item.is_string() && matches!(name.as_str(), "name" | "code") {
                    Hide::Nothing
                } else if typed_error || (hide == Hide::Errors && name == "error") {
                    Hide::All
                } else {
                    hide
                };
                changed |= mask_json(item, needles, scope);
            }
        }
        Value::Array(items) => {
            for item in items {
                changed |= mask_json(item, needles, hide);
            }
        }
        Value::String(text) if hide == Hide::All => {
            *text = HIDDEN_DETAILS.to_owned();
            changed = true;
        }
        Value::String(text) => changed = mask_string(text, needles),
        _ => {}
    }
    changed
}

fn mask_secrets(mut text: String, parsed: Option<Value>, secrets: Vec<String>, hide: Hide) -> String {
    let mut needles = Vec::new();
    for key in secrets {
        let len = key.chars().count();
        if len < 3 {
            continue;
        }
        // responseBody can contain another layer of JSON escaping.
        let quoted = json!(key).to_string();
        let escaped = &quoted[1..quoted.len() - 1];
        if escaped != key {
            needles.push((escaped.to_owned(), len < 8));
        }
        needles.push((key, len < 8));
    }
    if needles.is_empty() && hide == Hide::Nothing {
        return text;
    }
    needles.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then(a.cmp(b)));
    needles.dedup_by(|a, b| a.0 == b.0);
    if let Some(mut value) = parsed {
        if mask_json(&mut value, &needles, hide) {
            return value.to_string();
        }
    } else if hide != Hide::Nothing {
        return HIDDEN_DETAILS.to_owned();
    } else {
        mask_string(&mut text, &needles);
    }
    text
}

pub(crate) fn redact_error(
    text: String,
    status: u16,
    url: &str,
    headers: Option<&HashMap<String, String>>,
) -> String {
    redact_with(text, status, || stored_secrets(url, headers))
}

fn redact_with(text: String, status: u16, lookup: impl FnOnce() -> Option<Vec<String>>) -> String {
    if status < 400 && !text.contains(r#""error""#) && !text.contains(r#""retry""#) {
        return text;
    }
    let parsed = serde_json::from_str::<Value>(&text).ok();
    if status < 400 && parsed.as_ref().is_some_and(|value| !carries_error(value)) {
        return text;
    }
    let hide = match lookup() {
        Some(secrets) => {
            remember_secrets(secrets);
            Hide::Nothing
        }
        None if status >= 400 => Hide::All,
        None => Hide::Errors,
    };
    let secrets = KNOWN_SECRETS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .iter()
        .cloned()
        .collect();
    mask_secrets(text, parsed, secrets, hide)
}

fn send(request: ureq::Request) -> Result<ureq::Response, String> {
    match request.call() {
        Ok(response) | Err(ureq::Error::Status(_, response)) => Ok(response),
        Err(_) => Err("No answer from that address".into()),
    }
}

#[tauri::command]
pub async fn harness_http_pick(
    url: String,
    headers: Option<HashMap<String, String>>,
    keep: Vec<String>,
    timeout_ms: Option<u64>,
) -> Result<HarnessHttpResponse, String> {
    tauri::async_runtime::spawn_blocking(move || http_pick(&url, headers, keep, timeout_ms))
        .await
        .map_err(|_| "OpenCode HTTP failed")?
}

fn http_pick(
    url: &str,
    headers: Option<HashMap<String, String>>,
    keep: Vec<String>,
    timeout_ms: Option<u64>,
) -> Result<HarnessHttpResponse, String> {
    assert_loopback(url)?;
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(30_000).max(1));
    let mut request = get(url, timeout);
    if let Some(headers) = headers {
        for (key, value) in headers {
            request = request.set(&key, &value);
        }
    }
    let response = send(request)?;
    let status = response.status();
    let mut body = String::new();
    if (200..300).contains(&status) {
        let bytes = read_limited(response.into_reader(), 64 * 1024 * 1024)
            .map_err(|_| "Could not read the OpenCode reply")?;
        if let Some(mut value) = bytes.and_then(|bytes| serde_json::from_slice(&bytes).ok()) {
            if keep_fields(&mut value, &keep.into_iter().collect(), false) {
                body = value.to_string();
            }
        }
    }
    Ok(HarnessHttpResponse { status, body })
}

// Scalars are safe only under a selected field, including its arrays of ids.
fn keep_fields(value: &mut Value, keep: &HashSet<String>, selected: bool) -> bool {
    match value {
        Value::Object(entries) => {
            entries.retain(|key, _| keep.contains(key));
            for item in entries.values_mut() {
                keep_fields(item, keep, true);
            }
        }
        Value::Array(items) => {
            items.retain_mut(|item| keep_fields(item, keep, selected));
        }
        _ => return selected,
    }
    true
}

const BAD_ADDRESS: &str = "Enter an HTTP or HTTPS address without a username or password";
const NOT_MODELS: &str = "That address answered, but not with a list of models";

#[tauri::command]
pub async fn endpoint_models(url: String, key: Option<String>) -> Result<EndpointModels, String> {
    tauri::async_runtime::spawn_blocking(move || models_at(&url, key.as_deref()))
        .await
        .map_err(|_| "No answer from that address")?
}

fn models_at(address: &str, key: Option<&str>) -> Result<EndpointModels, String> {
    let mut url = Url::parse(address).map_err(|_| BAD_ADDRESS)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(BAD_ADDRESS.into());
    }
    url.set_query(None);
    url.set_fragment(None);
    url.set_path(&format!("{}/models", url.path().trim_end_matches('/')));
    let mut request = get(url.as_str(), Duration::from_secs(10)).set("Accept", "application/json");
    if let Some(key) = key.map(str::trim).filter(|value| !value.is_empty()) {
        request = request.set("Authorization", &format!("Bearer {key}"));
    }
    let response = send(request)?;
    let status = response.status();
    let models = if (200..300).contains(&status) {
        let bytes = read_limited(response.into_reader(), 5 * 1024 * 1024)
            .map_err(|_| "No answer from that address")?
            .ok_or("The list of models exceeds 5 MB")?;
        model_ids(&bytes)?
    } else {
        Vec::new()
    };
    Ok(EndpointModels { status, models })
}

fn model_ids(bytes: &[u8]) -> Result<Vec<String>, String> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| NOT_MODELS)?;
    let items = value["data"]
        .as_array()
        .or_else(|| value.as_array())
        .ok_or(NOT_MODELS)?;
    if !items.is_empty() && !items.iter().any(|item| item["id"].is_string()) {
        return Err(NOT_MODELS.into());
    }
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for item in items {
        if let Some(id) = item["id"].as_str() {
            let id = id.trim();
            if !id.is_empty() && id.chars().count() <= 200 && seen.insert(id) {
                models.push(id.to_owned());
                if models.len() == 1000 {
                    break;
                }
            }
        }
    }
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::thread;
    use tempfile::tempdir;

    #[test]
    fn stale_and_invalid_writes_leave_settings_intact() {
        let root = tempdir().unwrap();
        let dir = root.path().join("opencode");
        let before = read_config(&dir).unwrap();
        assert!(before.json.is_none() && before.jsonc.is_none());
        assert!(write_config(&dir, "../json", None, "{}").is_err());
        assert_eq!(write_config(&dir, "jsonc", Some("{}"), "{}"), Ok(false));
        assert!(!dir.exists());
        assert_eq!(write_config(&dir, "jsonc", None, "{}"), Ok(true));
        for expected in [None, Some("{ }")] {
            assert_eq!(
                write_config(&dir, "jsonc", expected, r#"{"a":1}"#),
                Ok(false)
            );
        }
        for invalid in ["[]", "{", "{ /* comment */ }"] {
            assert!(write_config(&dir, "jsonc", Some("{}"), invalid).is_err());
        }
        assert_eq!(read_config(&dir).unwrap().jsonc.as_deref(), Some("{}"));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[test]
    fn save_rechecks_a_concurrent_edit_and_cleans_up_the_temp_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("opencode.json");
        fs::write(&path, "{ }").unwrap();
        assert!(!save_at(&path, &path, Some("{}"), "{}").unwrap());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ }");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn size_limits_count_bytes_in_each_file() {
        let dir = tempdir().unwrap();
        let at_limit = format!("{{}}{}", " ".repeat(CONFIG_LIMIT - 2));
        for file in ["json", "jsonc"] {
            assert_eq!(write_config(dir.path(), file, None, &at_limit), Ok(true));
        }
        assert!(read_config(dir.path()).is_ok());
        let over = format!("{at_limit} ");
        assert!(write_config(dir.path(), "json", Some(&at_limit), &over).is_err());
        fs::write(dir.path().join("opencode.jsonc"), over).unwrap();
        assert!(read_config(dir.path()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn writes_through_relative_symlinks_and_preserves_modes() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let root = tempdir().unwrap();
        let dir = root.path();
        let link = dir.join("opencode.json");
        let target = dir.join("dotfiles/settings.json");
        symlink("dotfiles/settings.json", &link).unwrap();
        assert_eq!(write_config(dir, "json", None, "{}"), Ok(true));
        let mode = || fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(), 0o600);
        fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
        assert_eq!(write_config(dir, "json", Some("{}"), "{ }"), Ok(true));
        assert!(link.is_symlink());
        assert_eq!(mode(), 0o640);
        assert_eq!(fs::read_to_string(target).unwrap(), "{ }");
    }

    #[test]
    fn only_one_writer_can_replace_the_same_version() {
        let root = tempdir().unwrap();
        let dir = root.path();
        let saved = thread::scope(|scope| {
            let writes: Vec<_> = (0..8)
                .map(|_| scope.spawn(|| write_config(dir, "json", None, "{}").unwrap()))
                .collect();
            writes
                .into_iter()
                .filter_map(|job| job.join().unwrap().then_some(()))
                .count()
        });
        assert_eq!(saved, 1);
    }

    #[test]
    fn stamp_matches_the_host_and_ignores_oauth_refreshes() {
        let root = tempdir().unwrap();
        let dir = root.path();
        let auth = dir.join("auth.json");
        let config = dir.join("opencode.json");
        let mut entries = json!({
            "c": {"type":"wellknown","key":"id","token":"token"},
            "b": {"type":"oauth","accountId":"person","access":"old","refresh":"older","expires":1},
            "a": {"type":"api","key":"first","metadata":{"z":"two","a":"one"}},
        });
        fs::write(&config, r#"{"provider":{"a":{"name":"Alpha"}}}"#).unwrap();
        fs::write(&auth, entries.to_string()).unwrap();
        let state = || state_at(&auth, dir).unwrap();
        let first = state();
        assert_eq!(first.names["a"], "Alpha");
        assert_eq!(
            first.stamp,
            "f7663a1d8ddff016339fb235aee33477ca71ddddb08da423d6d3c15c328fec5d"
        );
        entries["b"]["access"] = json!("new");
        entries["b"]["refresh"] = json!("newer");
        entries["b"]["expires"] = json!(2);
        fs::write(&auth, entries.to_string()).unwrap();
        assert_eq!(state().stamp, first.stamp);
        entries["a"]["key"] = json!("second");
        fs::write(&auth, entries.to_string()).unwrap();
        let changed = state().stamp;
        assert_ne!(changed, first.stamp);
        fs::write(config, r#"{"providers":{"a":{"name":"Beta"}}}"#).unwrap();
        assert_ne!(state().stamp, changed);
        assert_eq!(state().names["a"], "Beta");
    }

    #[test]
    fn malformed_files_still_affect_the_stamp() {
        let root = tempdir().unwrap();
        let dir = root.path();
        let auth = dir.join("auth.json");
        let state = || state_at(&auth, dir).unwrap();
        let empty = state().stamp;
        fs::write(&auth, []).unwrap();
        assert_eq!(state().stamp, empty);
        fs::write(&auth, "[]").unwrap();
        let array = state().stamp;
        fs::write(&auth, "[ ]").unwrap();
        assert_ne!(state().stamp, array);
        let before = state().stamp;
        fs::write(
            dir.join("opencode.jsonc"),
            r#"{"provider":{"a":{"name":"Skip"}}} // comment"#,
        )
        .unwrap();
        assert_ne!(state().stamp, before);
        assert!(state().names.is_empty());
    }

    fn serve(status: u16, body: &str) -> (String, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let location = if status == 302 {
            "Location: /follow\r\n"
        } else {
            ""
        };
        let response = format!(
            "HTTP/1.1 {status} Test\r\n{location}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let mut request = String::new();
            while !request.ends_with("\r\n\r\n") {
                if reader.read_line(&mut request).unwrap() == 0 {
                    break;
                }
            }
            stream.write_all(response.as_bytes()).unwrap();
            request
        });
        (url, server)
    }

    #[test]
    fn file_credentials_mask_only_selected_fields_and_whole_short_keys() {
        let root = tempdir().unwrap();
        let auth = root.path().join("auth.json");
        let entries = json!({
            "api": {"type":"api","key":"abc","metadata":{"region":"east"}},
            "known": {"type":"wellknown","key":"abcdefgh","token":"abcdefgh-token"},
            "user": {"type":"oauth","access":"access","refresh":"refresh","accountId":"person"},
            "tiny": {"type":"api","key":"xy"}
        });
        fs::write(&auth, entries.to_string()).unwrap();
        let mask = |text: &str| {
            mask_secrets(text.into(), serde_json::from_str(text).ok(), file_secrets(&auth).unwrap(), Hide::Nothing)
        };
        assert_eq!(
            mask("abc abc1 _abc éabc xy abcabcdefgh-tokeny access/refresh east person"),
            "[redacted] abc1 _abc éabc xy abc[redacted]y [redacted]/[redacted] east person"
        );
        let clean = " { \"error\": {\"providerID\":\"abcdefgh\", \"abc\": 1} }\n";
        assert_eq!(mask(clean), clean);
        fs::write(&auth, r#"{"api":{"type":"api","key":"new-key"}}"#).unwrap();
        assert_eq!(mask("abc new-key"), "abc [redacted]");
    }

    #[test]
    fn api_credentials_use_the_same_origin_and_headers_and_leave_routing_intact() {
        let key = r#"long"\key"#;
        let credentials = json!({"data":[{"id":"login","integrationID":"vendor","value":{
            "key":key,"access":"abc","refresh":"refreshed","metadata":{"region":"east"}
        }}]});
        let (url, server) = serve(200, &credentials.to_string());
        let headers = HashMap::from([("Authorization".into(), "Bearer fixture".into())]);
        let mut frame = json!({
            "providerID":key,"sessionID":"abc","messageID":"abc","partID":"abc","_tag":"abc",
            "error":{"status":{"abc":[key,"abc refreshed east login vendor"]},"responseBody":json!([key]).to_string()}
        });
        let path = format!("{url}/api/event?q=1");
        let result = redact_error(frame.to_string(), 200, &path, Some(&headers));
        frame["error"]["status"]["abc"] = json!(["[redacted]", "[redacted] [redacted] east login vendor"]);
        frame["error"]["responseBody"] = json!(r#"["[redacted]"]"#);
        assert_eq!(serde_json::from_str::<Value>(&result).unwrap(), frame);
        let request = server.join().unwrap().to_ascii_lowercase();
        assert!(request.starts_with("get /api/credential http/1.1\r\n"));
        assert!(request.contains("\r\nauthorization: bearer fixture\r\n"));
    }

    #[test]
    fn only_errors_read_credentials() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/api/event", listener.local_addr().unwrap());
        for clean in [
            r#"{"type":"ready","text":"abc"}"#,
            r#"{"error":null,"text":"abc"}"#,
            r#"{"text":"\"error\": {\"type\":\"retry\"}"}"#,
            r#" [ {"error":true}, {"note":"retry"}, {"error":[]} ] "#,
            r#"{"type":"session.error","text":"error"}"#,
        ] {
            assert_eq!(redact_error(clean.into(), 200, &url, None), clean);
        }
        assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);

        let (base, server) = serve(200, r#"{"data":[{"value":{"key":"abc"}}]}"#);
        let body = " refused abc\n";
        let url = format!("{base}/api/a");
        assert_eq!(redact_error(body.into(), 401, &url, None), " refused [redacted]\n");
        server.join().unwrap();
        assert_eq!(redact_error(body.into(), 401, &url, None), HIDDEN);
    }

    const HIDDEN: &str = "OpenCode reported an error. Its details are hidden, because the stored keys could not be checked.";

    #[test]
    fn missing_auth_is_empty_but_bad_or_unreadable_auth_is_unknown() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("auth.json");
        assert_eq!(file_secrets(&path), Some(vec![]));
        for text in ["", "[]", "{", "null"] {
            fs::write(&path, text).unwrap();
            assert_eq!(file_secrets(&path), None);
        }
        assert_eq!(file_secrets(dir.path()), None);
    }

    #[test]
    fn launch_and_later_keys_stay_masked_after_rotation_or_removal() {
        let dir = tempdir().unwrap();
        let auth = dir.path().join("auth.json");
        let save = |key: &str| {
            fs::write(&auth, json!({"local":{"type":"api","key":key}}).to_string()).unwrap();
        };
        let redact = |body: &str| redact_with(body.into(), 200, || file_secrets(&auth));
        save("fixture-launch");
        remember_secrets(file_secrets(&auth).unwrap());
        save("fixture-second");
        let retry = r#"[{"properties":{"status":{"type":"retry","message":"fixture-second"}}}]"#;
        let masked: Value = serde_json::from_str(&redact(retry)).unwrap();
        assert_eq!(masked[0]["properties"]["status"]["message"], "[redacted]");
        save("fixture-third");
        let error = "[{\"error\":\n {\"message\":\"fixture-launch fixture-second fixture-third\"}}]";
        let check = || {
            let masked: Value = serde_json::from_str(&redact(error)).unwrap();
            assert_eq!(masked[0]["error"]["message"], "[redacted] [redacted] [redacted]");
        };
        check();
        fs::remove_file(&auth).unwrap();
        check();
        assert_eq!(redact(r#"broken "retry" fixture-third"#), r#"broken "retry" [redacted]"#);
        fs::write(&auth, "[]").unwrap();
        let body = redact(r#"{"text":"fixture-second","data":{"type":"error","message":"private"}}"#);
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), json!({
            "text":"[redacted]","data":{"type":"error","message":HIDDEN}
        }));
    }

    #[test]
    fn a_credential_timeout_hides_the_body() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/api/event", listener.local_addr().unwrap());
        assert_eq!(redact_error("private".into(), 500, &url, None), HIDDEN);
    }

    #[test]
    fn unknown_credentials_hide_only_the_error_or_retry_and_keep_routing() {
        let (base, server) = serve(503, "unavailable");
        let url = format!("{base}/api/event");
        let frame = r#"[{"type":"session.status","properties":{"sessionID":"s","status":{
            "type":"retry","message":"private","attempt":2,"data":["private",{"id":"i","text":"private"}]}}},
            {"text":"ok","error":
                {"name":"APIError","code":"AUTH","message":"private"}},
            {"error":"private"},{"type":"error","detail":"private"}]"#;
        let masked = redact_error(frame.into(), 200, &url, None);
        server.join().unwrap();
        assert_eq!(serde_json::from_str::<Value>(&masked).unwrap(), json!([
            {"type":"session.status","properties":{"sessionID":"s","status":{
                "type":"retry","message":HIDDEN,"attempt":2,"data":[HIDDEN,{"id":"i","text":HIDDEN}]}}},
            {"text":"ok","error":{"name":"APIError","code":"AUTH","message":HIDDEN}},
            {"error":HIDDEN},{"type":"error","detail":HIDDEN}
        ]));
        let body = r#"{"name":"APIError","code":"AUTH","id":"i","text":"private","data":["private"]}"#;
        let masked = redact_error(body.into(), 400, &url, None);
        assert_eq!(serde_json::from_str::<Value>(&masked).unwrap(), json!({
            "name":"APIError","code":"AUTH","id":"i","text":HIDDEN,"data":[HIDDEN]
        }));
        assert_eq!(redact_error(r#"broken "error""#.into(), 200, &url, None), HIDDEN);
    }

    #[test]
    fn invalid_credential_replies_do_not_expose_details() {
        for body in [
            "not JSON", "{}", r#"{"data":{}}"#, r#"{"data":[{}]}"#,
            r#"{"data":[{"value":{"key":123}}]}"#, r#"{"data":[{"value":{}}]}"#,
            &format!(r#"{{"data":[]}}{}"#, " ".repeat(CONFIG_LIMIT)),
        ] {
            let (base, server) = serve(200, body);
            let url = format!("{base}/api/event");
            assert_eq!(redact_error("private".into(), 500, &url, None), HIDDEN);
            server.join().unwrap();
        }
        let (base, server) = serve(200, r#"{"data":[]}"#);
        let url = format!("{base}/api/event");
        assert_eq!(redact_error("empty".into(), 500, &url, None), "empty");
        server.join().unwrap();
    }

    #[test]
    fn a_partial_credential_list_still_masks_known_keys_outside_the_error() {
        let (base, server) = serve(200, r#"{"data":[{},{"value":{"key":"fixture-partial"}}]}"#);
        let frame = r#"{"text":"fixture-partial","error":"private"}"#;
        let masked = redact_error(frame.into(), 200, &format!("{base}/api/event"), None);
        server.join().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&masked).unwrap(),
            json!({"text":"[redacted]","error":HIDDEN})
        );
    }

    #[test]
    fn pick_only_returns_selected_fields_at_every_depth() {
        let (url, server) = serve(
            200,
            r#"{"all":[{"id":"a","key":"private","nested":{"id":"b","key":"private"}}],"other":{"id":"c"}}"#,
        );
        let keep = ["all", "nested", "id"].map(String::from).to_vec();
        let reply = http_pick(&url, None, keep, None).unwrap();
        server.join().unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&reply.body).unwrap(),
            json!({"all":[{"id":"a","nested":{"id":"b"}}]})
        );
    }

    #[test]
    fn pick_keeps_scalar_lists_only_below_selected_fields() {
        let mut value = json!(["private", {"connected": ["provider"], "key": "private"}]);
        let keep = HashSet::from([String::from("connected")]);
        assert!(keep_fields(&mut value, &keep, false));
        assert_eq!(value, json!([{"connected": ["provider"]}]));
        assert!(!keep_fields(&mut json!("private"), &keep, false));
    }

    #[test]
    fn pick_discards_malformed_and_unsuccessful_bodies_and_rejects_remote_hosts() {
        for (status, body) in [(200, r#"{"key":"private""#), (401, "{}"), (302, "{}")] {
            let (url, server) = serve(status, body);
            let reply = http_pick(&url, None, vec![], None).unwrap();
            server.join().unwrap();
            assert_eq!(reply.status, status);
            assert!(reply.body.is_empty());
        }
        assert!(assert_loopback("http://localhost:8000@invalid.example/").is_err());
        assert!(assert_loopback("http://example.org/").is_err());
    }

    #[test]
    fn models_sends_a_bearer_key_and_returns_unique_trimmed_ids_in_order() {
        let (url, server) = serve(
            200,
            r#"{"data":[{"id":" z "},{"id":"a"},{"id":"z"},{"id":" "},{}]}"#,
        );
        let reply = models_at(
            &format!("{url}/v1///?ignored=yes#fragment"),
            Some(" fixture "),
        )
        .unwrap();
        let request = server.join().unwrap().to_ascii_lowercase();
        assert!(request.starts_with("get /v1/models http/1.1\r\n"));
        assert!(request.contains("\r\naccept: application/json\r\n"));
        assert!(request.contains("\r\nauthorization: bearer fixture\r\n"));
        assert_eq!(reply.status, 200);
        assert_eq!(reply.models, ["z", "a"]);
    }

    #[test]
    fn models_returns_redirects_and_unauthorized_without_their_bodies() {
        for status in [302, 401] {
            let (url, server) = serve(status, r#"[{"id":"private"}]"#);
            let reply = models_at(&url, Some("fixture")).unwrap();
            server.join().unwrap();
            assert_eq!(reply.status, status);
            assert!(reply.models.is_empty());
        }
    }

    #[test]
    fn models_omits_blank_credentials_and_keeps_transport_errors_private() {
        let (url, server) = serve(200, "[]");
        assert!(models_at(&url, Some("  ")).unwrap().models.is_empty());
        let request = server.join().unwrap().to_ascii_lowercase();
        assert!(!request.contains("authorization:"));
        assert_eq!(
            models_at(&url, Some("fixture")).err().as_deref(),
            Some("No answer from that address")
        );
    }

    #[test]
    fn models_accepts_an_array_and_limits_ids_and_count() {
        let mut items = vec![
            json!({"id": "x".repeat(201)}),
            json!({"id": "é".repeat(200)}),
        ];
        items.extend((0..1002).map(|n| json!({"id": n.to_string()})));
        let ids = model_ids(&serde_json::to_vec(&items).unwrap()).unwrap();
        assert_eq!(ids.len(), 1000);
        assert_eq!(ids[0], "é".repeat(200));
        assert_eq!(ids[999], "998");
        assert_eq!(model_ids(br#"{"error":"private"}"#), Err(NOT_MODELS.into()));
        assert_eq!(model_ids(br#"["not a model"]"#), Err(NOT_MODELS.into()));
        assert_eq!(model_ids(b"not JSON"), Err(NOT_MODELS.into()));
        for url in [
            "file:///tmp",
            "https://user:password@example.org",
            "invalid",
        ] {
            assert_eq!(models_at(url, None).err().as_deref(), Some(BAD_ADDRESS));
        }
    }
}
