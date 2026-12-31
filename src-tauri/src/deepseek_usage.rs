//! DeepSeek prepaid balance and estimated spend from dsh's own session logs.
//! Credentials stay in the native process.

use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

const MAX_OUTPUT: u64 = 256 * 1024;
const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;
/// The panel turns this into its own "no key" line.
const NO_KEY: &str = "no key";
const BALANCE_URL: &str = "https://api.deepseek.com/user/balance";
const DEFAULT_MODEL: &str = "deepseek-v4-pro";
const PEAK_WINDOWS: [(u8, u8); 2] = [(1, 4), (6, 10)];

struct Price {
    hit: f64,
    miss: f64,
    out: f64,
}

const FLASH_PRICE: Price = Price {
    hit: 0.006,
    miss: 0.30,
    out: 1.20,
};

const PRO_PRICE: Price = Price {
    hit: 0.044,
    miss: 1.32,
    out: 3.96,
};

#[derive(Clone, Debug, PartialEq)]
struct Call {
    /// The request itself: a forked chat's log starts with a copy of its
    /// parent's lines, and a copy must not count again.
    id: String,
    time_ms: i64,
    cost: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
struct Spend {
    today: f64,
    week: f64,
    month: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeepSeekUsage {
    balance: Value,
    /// Why there is no balance. The spend comes from this Mac, so it still shows.
    balance_error: Option<String>,
    spend: Option<Spend>,
}

struct CachedFile {
    mtime_nanos: u128,
    length: u64,
    calls: Vec<Call>,
}

#[derive(Default)]
struct FileCache {
    files: HashMap<PathBuf, CachedFile>,
}

static FILE_CACHE: OnceLock<Mutex<FileCache>> = OnceLock::new();

fn session_cache() -> &'static Mutex<FileCache> {
    FILE_CACHE.get_or_init(|| Mutex::new(FileCache::default()))
}

fn deepseek_key() -> Option<String> {
    if let Some(key) = crate::harness::deepseek_api_key()
        .map(|key| key.trim().to_owned())
        .filter(|key| !key.is_empty())
    {
        return Some(key);
    }
    #[cfg(target_os = "macos")]
    {
        let args = [
            "find-generic-password".to_owned(),
            "-s".to_owned(),
            "deepseek-api".to_owned(),
            "-w".to_owned(),
        ];
        if let Some(secret) = crate::rate_limits::security_output(&args) {
            let key = secret.trim();
            if !key.is_empty() {
                return Some(key.to_owned());
            }
        }
    }
    None
}

fn deepseek_body(response: ureq::Response) -> Result<String, String> {
    let code = response.status();
    if !(200..300).contains(&code) {
        return Err(format!("DeepSeek returned {code}"));
    }
    let mut body = String::new();
    response
        .into_reader()
        .take(MAX_OUTPUT)
        .read_to_string(&mut body)
        .map_err(|_| "Could not read DeepSeek usage".to_owned())?;
    Ok(body)
}

fn fetch_balance(key: &str) -> Result<String, String> {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(15))
        .build();
    match agent
        .get(BALANCE_URL)
        .set("Authorization", &format!("Bearer {key}"))
        .call()
    {
        Ok(response) => deepseek_body(response),
        Err(ureq::Error::Status(code, _)) => Err(format!("DeepSeek returned {code}")),
        Err(_) => Err("Could not reach DeepSeek".to_owned()),
    }
}

#[tauri::command]
pub async fn deepseek_usage(
    day_start: i64,
    week_start: i64,
    month_start: i64,
) -> Result<String, String> {
    if crate::harness::smoke_agent_dir().is_some() {
        return Err("Off in smoke runs".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let key = deepseek_key();
        let (balance, spend) = std::thread::scope(|scope| {
            let balance = scope.spawn(|| match &key {
                Some(key) => fetch_balance(key),
                None => Err(NO_KEY.to_owned()),
            });
            let spend = sessions_spend(day_start, week_start, month_start);
            let balance = balance
                .join()
                .unwrap_or_else(|_| Err("Could not reach DeepSeek".to_owned()));
            (balance, spend)
        });
        usage_report(balance, spend)
    })
    .await
    .map_err(|_| "Could not read DeepSeek usage".to_owned())?
}

fn usage_report(balance: Result<String, String>, spend: Option<Spend>) -> Result<String, String> {
    let (balance, balance_error) = match balance {
        Ok(body) => (serde_json::from_str(&body).unwrap_or(Value::Null), None),
        Err(error) if spend.is_none() => return Err(error),
        Err(error) if error == NO_KEY => (Value::Null, Some("No DeepSeek key".to_owned())),
        Err(error) => (Value::Null, Some(error)),
    };
    serde_json::to_string(&DeepSeekUsage {
        balance,
        balance_error,
        spend,
    })
    .map_err(|_| "Could not read DeepSeek usage".to_owned())
}

fn is_peak(time_ms: i64) -> bool {
    let Ok(dt) = time::OffsetDateTime::from_unix_timestamp(time_ms.div_euclid(1000)) else {
        return false;
    };
    if dt.weekday().number_days_from_monday() >= 5 {
        return false;
    }
    let hour = dt.hour();
    PEAK_WINDOWS
        .iter()
        .any(|&(start, end)| hour >= start && hour < end)
}

fn price_for(model: &str) -> &'static Price {
    let name = match model {
        "deepseek-v4-flash" | "deepseek-v4-flash-vision-exp" => "deepseek-flash",
        other => other,
    };
    match name {
        "deepseek-flash" => &FLASH_PRICE,
        "deepseek-v4-pro" => &PRO_PRICE,
        _ => &PRO_PRICE,
    }
}

fn call_cost(model: &str, miss: u64, hit: u64, out: u64, time_ms: i64) -> f64 {
    let price = price_for(model);
    let cost = (miss as f64 * price.miss + hit as f64 * price.hit + out as f64 * price.out) / 1e6;
    if is_peak(time_ms) {
        cost
    } else {
        cost / 2.0
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(value) => !value.is_empty(),
        Value::Object(value) => !value.is_empty(),
    }
}

fn usage_of(data: &Map<String, Value>) -> Option<&Map<String, Value>> {
    let from_message = data
        .get("message")
        .and_then(Value::as_object)
        .and_then(|message| message.get("usage"))
        .and_then(Value::as_object)
        .filter(|usage| !usage.is_empty());
    if from_message.is_some() {
        return from_message;
    }
    data.get("usage")
        .and_then(Value::as_object)
        .filter(|usage| !usage.is_empty())
}

fn model_of(data: &Map<String, Value>) -> String {
    let message = data.get("message").and_then(Value::as_object);
    let model = message
        .and_then(|message| message.get("source"))
        .and_then(Value::as_object)
        .and_then(|source| source.get("model"))
        .filter(|value| truthy(value))
        .or_else(|| {
            message
                .and_then(|message| message.get("model"))
                .filter(|value| truthy(value))
        })
        .or_else(|| data.get("model").filter(|value| truthy(value)));
    let id = match model {
        Some(Value::String(model)) => Some(model.as_str()),
        Some(Value::Object(model)) => model.get("id").and_then(Value::as_str),
        _ => None,
    };
    id.filter(|id| !id.is_empty())
        .unwrap_or(DEFAULT_MODEL)
        .to_owned()
}

fn token_count(value: Option<&Value>) -> u64 {
    match value {
        Some(Value::Number(number)) => number
            .as_u64()
            .or_else(|| number.as_f64().map(|value| value.max(0.0) as u64))
            .unwrap_or(0),
        Some(Value::String(text)) => text
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite())
            .map(|value| value.max(0.0) as u64)
            .unwrap_or(0),
        _ => 0,
    }
}

fn json_key(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "null".to_owned(),
        Some(Value::Number(number)) => {
            if let Some(value) = number.as_i64() {
                format!("n:{value}")
            } else if let Some(value) = number.as_u64() {
                format!("n:{value}")
            } else {
                format!("n:{}", number.as_f64().unwrap_or(0.0))
            }
        }
        Some(Value::String(value)) => format!("s:{value}"),
        Some(value) => format!("j:{value}"),
    }
}

fn json_time_ms(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_f64().map(|number| number as i64))
}

/// The log lines that each stand for one paid request. Shortening a long chat is
/// a request of its own, logged as a summary.
const BILLED_LINES: [&str; 2] = ["assistant/message", COMPACTION_LINE];
const COMPACTION_LINE: &str = "compaction/summary";

fn parse_billed_line(line: &str, seen: &mut HashSet<(String, String)>, calls: &mut Vec<Call>) {
    let Ok(object) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let Some(object) = object.as_object() else {
        return;
    };
    let Some(kind) = object
        .get("type")
        .and_then(Value::as_str)
        .filter(|kind| BILLED_LINES.contains(kind))
    else {
        return;
    };
    let data = object.get("data").and_then(Value::as_object);
    let field = |name: &str| json_key(data.and_then(|data| data.get(name)));
    // A summary has no turn or step, only its own id.
    let key = if kind == COMPACTION_LINE {
        (kind.to_owned(), field("compactionId"))
    } else {
        (field("turn"), field("step"))
    };
    let id = format!("{}/{}", key.0, key.1);
    if !seen.insert(key) {
        return;
    }
    let Some(data) = data else {
        return;
    };
    let Some(usage) = usage_of(data) else {
        return;
    };
    let Some(time_ms) = object.get("time").and_then(json_time_ms) else {
        return;
    };
    let model = model_of(data);
    let miss = token_count(usage.get("inputTokens"));
    let hit = token_count(usage.get("cacheReadTokens"));
    let out = token_count(usage.get("outputTokens"));
    calls.push(Call {
        id: format!("{time_ms}/{id}/{miss}/{hit}/{out}"),
        time_ms,
        cost: call_cost(&model, miss, hit, out, time_ms),
    });
}

enum LineRead {
    Line,
    TooLong,
    Eof,
}

fn read_capped_line<R: BufRead>(reader: &mut R, buf: &mut Vec<u8>) -> std::io::Result<LineRead> {
    buf.clear();
    let mut truncated = false;
    let mut saw_any = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if !saw_any {
                return Ok(LineRead::Eof);
            }
            break;
        }
        saw_any = true;
        let newline = available.iter().position(|&byte| byte == b'\n');
        let (line_len, consumed, done) = match newline {
            Some(position) => (position, position + 1, true),
            None => (available.len(), available.len(), false),
        };
        if !truncated {
            let room = MAX_LINE_BYTES.saturating_sub(buf.len());
            let take = line_len.min(room);
            buf.extend_from_slice(&available[..take]);
            if take < line_len {
                truncated = true;
            }
        }
        reader.consume(consumed);
        if done {
            break;
        }
    }
    if truncated {
        Ok(LineRead::TooLong)
    } else {
        Ok(LineRead::Line)
    }
}

fn read_calls(path: &Path) -> Vec<Call> {
    let Ok(file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let Ok(decoder) = zstd::stream::read::Decoder::new(file) else {
        return Vec::new();
    };
    let mut reader = BufReader::new(decoder);
    let mut seen = HashSet::new();
    let mut calls = Vec::new();
    let mut buf = Vec::new();
    loop {
        match read_capped_line(&mut reader, &mut buf) {
            Ok(LineRead::Line) => {
                let line = String::from_utf8_lossy(&buf);
                if !BILLED_LINES.iter().any(|kind| line.contains(kind)) {
                    continue;
                }
                parse_billed_line(&line, &mut seen, &mut calls);
            }
            Ok(LineRead::TooLong) => continue,
            Ok(LineRead::Eof) | Err(_) => break,
        }
    }
    calls
}

fn modified_nanos(metadata: &std::fs::Metadata) -> Option<u128> {
    metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_nanos())
}

fn modified_ms(metadata: &std::fs::Metadata) -> Option<i64> {
    modified_nanos(metadata).map(|nanos| (nanos / 1_000_000) as i64)
}

impl FileCache {
    fn calls_for(&mut self, path: &Path, metadata: &std::fs::Metadata) -> Vec<Call> {
        let Some(mtime_nanos) = modified_nanos(metadata) else {
            return read_calls(path);
        };
        let length = metadata.len();
        if let Some(entry) = self.files.get(path) {
            if entry.mtime_nanos == mtime_nanos && entry.length == length {
                return entry.calls.clone();
            }
        }
        let calls = read_calls(path);
        self.files.insert(
            path.to_path_buf(),
            CachedFile {
                mtime_nanos,
                length,
                calls: calls.clone(),
            },
        );
        calls
    }
}

fn sum_windows(calls: &[Call], day_start: i64, week_start: i64, month_start: i64) -> Spend {
    let mut spend = Spend {
        today: 0.0,
        week: 0.0,
        month: 0.0,
    };
    for call in calls {
        if call.time_ms >= month_start {
            spend.month += call.cost;
        }
        if call.time_ms >= week_start {
            spend.week += call.cost;
        }
        if call.time_ms >= day_start {
            spend.today += call.cost;
        }
    }
    spend
}

fn collect_calls(dir: &Path, cutoff: i64, cache: &mut FileCache) -> Option<Vec<Call>> {
    if !dir.is_dir() {
        return None;
    }
    let mut calls = Vec::new();
    let mut counted = HashSet::new();
    let projects = std::fs::read_dir(dir).ok()?;
    for project in projects.flatten() {
        let project_path = project.path();
        if !project_path.is_dir() {
            continue;
        }
        let Ok(sessions) = std::fs::read_dir(&project_path) else {
            continue;
        };
        for session in sessions.flatten() {
            let session_path = session.path();
            if !session_path.is_dir() {
                continue;
            }
            let file = session_path.join("session.v3.jsonl.zstd");
            let Ok(metadata) = std::fs::metadata(&file) else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            let Some(mtime_ms) = modified_ms(&metadata) else {
                continue;
            };
            if mtime_ms < cutoff {
                continue;
            }
            for call in cache.calls_for(&file, &metadata) {
                if counted.insert(call.id.clone()) {
                    calls.push(call);
                }
            }
        }
    }
    Some(calls)
}

fn sessions_spend(day_start: i64, week_start: i64, month_start: i64) -> Option<Spend> {
    let home = crate::dirs_home()?;
    let dir = PathBuf::from(home).join(".dsh/sessions");
    let cutoff = week_start.min(month_start);
    let mut cache = session_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let calls = collect_calls(&dir, cutoff, &mut cache)?;
    Some(sum_windows(&calls, day_start, week_start, month_start))
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::{Date, Month, PrimitiveDateTime, Time};

    fn utc_ms(year: i32, month: Month, day: u8, hour: u8, minute: u8) -> i64 {
        let date = Date::from_calendar_date(year, month, day).unwrap();
        let time = Time::from_hms(hour, minute, 0).unwrap();
        PrimitiveDateTime::new(date, time)
            .assume_utc()
            .unix_timestamp()
            * 1000
    }

    fn assert_close(actual: f64, expected: f64) {
        assert!((actual - expected).abs() < 1e-12, "{actual} != {expected}");
    }

    fn write_zstd(path: &Path, lines: &[String]) {
        let body = lines.join("\n");
        let compressed = zstd::stream::encode_all(body.as_bytes(), 0).unwrap();
        std::fs::write(path, compressed).unwrap();
    }

    fn call_line(turn: u32, step: u32, model: &str, input: u64, time_ms: i64) -> String {
        serde_json::json!({
            "type": "assistant/message",
            "time": time_ms,
            "data": {
                "turn": turn,
                "step": step,
                "message": {
                    "model": model,
                    "usage": {
                        "inputTokens": input,
                        "cacheReadTokens": 0,
                        "outputTokens": 0,
                    }
                }
            }
        })
        .to_string()
    }

    #[test]
    fn peak_hours_weekday_weekend_and_edges() {
        for (hour, expected) in [
            (0, false),
            (1, true),
            (3, true),
            (4, false),
            (5, false),
            (6, true),
            (9, true),
            (10, false),
            (23, false),
        ] {
            assert_eq!(
                is_peak(utc_ms(2026, Month::January, 5, hour, 0)),
                expected,
                "Monday {hour}:00 UTC"
            );
        }
        assert!(is_peak(utc_ms(2026, Month::January, 5, 3, 59)));
        assert!(!is_peak(utc_ms(2026, Month::January, 5, 4, 0)));
        assert!(!is_peak(utc_ms(2026, Month::January, 10, 2, 0)));
        assert!(!is_peak(utc_ms(2026, Month::January, 11, 7, 0)));
        assert!(is_peak(utc_ms(2026, Month::January, 9, 2, 0)));
    }

    #[test]
    fn flash_cost_is_half_price_off_peak() {
        let peak = utc_ms(2026, Month::January, 5, 2, 0);
        let off_peak = utc_ms(2026, Month::January, 5, 12, 0);
        assert_close(call_cost("deepseek-flash", 1_000_000, 0, 0, peak), 0.30);
        assert_close(call_cost("deepseek-flash", 1_000_000, 0, 0, off_peak), 0.15);
        assert_close(call_cost("deepseek-flash", 0, 1_000_000, 0, peak), 0.006);
        assert_close(call_cost("deepseek-flash", 0, 0, 1_000_000, peak), 1.20);
    }

    #[test]
    fn model_aliases_and_unknown_models_use_the_right_price() {
        let peak = utc_ms(2026, Month::January, 5, 2, 0);
        for model in ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"] {
            assert_close(call_cost(model, 1_000_000, 0, 0, peak), 0.30);
        }
        assert_close(call_cost("deepseek-v4-pro", 1_000_000, 0, 0, peak), 1.32);
        assert_close(call_cost("unknown-model", 1_000_000, 0, 0, peak), 1.32);
    }

    #[test]
    fn dedupes_by_turn_and_step_per_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.v3.jsonl.zstd");
        let peak = utc_ms(2026, Month::January, 5, 2, 0);
        write_zstd(
            &path,
            &[
                call_line(1, 1, "deepseek-flash", 1_000_000, peak),
                call_line(1, 1, "deepseek-flash", 2_000_000, peak),
                call_line(1, 2, "deepseek-flash", 1_000_000, peak),
            ],
        );
        let calls = read_calls(&path);
        assert_eq!(calls.len(), 2);
        assert_close(calls[0].cost, 0.30);
        assert_close(calls[1].cost, 0.30);
    }

    #[test]
    fn a_forked_chat_does_not_count_its_parents_calls_again() {
        let dir = tempfile::tempdir().unwrap();
        let peak = utc_ms(2026, Month::January, 5, 2, 0);
        let parent = call_line(1, 1, "deepseek-flash", 1_000_000, peak);
        let own = call_line(2, 1, "deepseek-flash", 1_000_000, peak + 5);
        // Same turn and step as the parent's, but a request of its own.
        let other = call_line(1, 1, "deepseek-flash", 1_000_000, peak + 9);
        for (name, lines) in [
            ("parent", vec![parent.clone()]),
            ("fork", vec![parent, own]),
            ("other", vec![other]),
        ] {
            let session = dir.path().join("project").join(name);
            std::fs::create_dir_all(&session).unwrap();
            write_zstd(&session.join("session.v3.jsonl.zstd"), &lines);
        }
        let calls = collect_calls(dir.path(), 0, &mut FileCache::default()).unwrap();
        assert_eq!(calls.len(), 3);
    }

    #[test]
    fn counts_each_compaction_summary_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.v3.jsonl.zstd");
        let peak = utc_ms(2026, Month::January, 5, 2, 0);
        let summary = |id: &str| {
            serde_json::json!({
                "type": "compaction/summary",
                "time": peak,
                "data": {
                    "compactionId": id,
                    "model": "deepseek-v4-flash",
                    "usage": {"inputTokens": 1_000_000, "outputTokens": 0, "cacheReadTokens": 0},
                }
            })
            .to_string()
        };
        write_zstd(
            &path,
            &[
                call_line(1, 1, "deepseek-flash", 1_000_000, peak),
                summary("a"),
                summary("b"),
                summary("b"),
            ],
        );
        let calls = read_calls(&path);
        assert_eq!(calls.len(), 3);
        assert!(calls.iter().all(|call| (call.cost - 0.30).abs() < 1e-12));
    }

    #[test]
    fn sums_calls_by_window() {
        let calls = vec![
            Call {
                id: "500".into(),
                time_ms: 500,
                cost: 1.0,
            },
            Call {
                id: "1500".into(),
                time_ms: 1500,
                cost: 2.0,
            },
            Call {
                id: "2500".into(),
                time_ms: 2500,
                cost: 4.0,
            },
            Call {
                id: "3500".into(),
                time_ms: 3500,
                cost: 8.0,
            },
        ];
        assert_eq!(
            sum_windows(&calls, 3000, 2000, 1000),
            Spend {
                today: 8.0,
                week: 12.0,
                month: 14.0,
            }
        );
    }

    #[test]
    fn truncated_zstd_file_keeps_calls_read_so_far() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.v3.jsonl.zstd");
        let peak = utc_ms(2026, Month::January, 5, 2, 0);
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut lines = Vec::new();
        for index in 0..2000u32 {
            let mut padding = String::new();
            for _ in 0..80 {
                state = state
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                padding.push((b'a' + ((state >> 33) % 26) as u8) as char);
            }
            lines.push(
                serde_json::json!({
                    "type": "assistant/message",
                    "time": peak,
                    "padding": padding,
                    "data": {
                        "turn": index / 10,
                        "step": index % 10,
                        "message": {
                            "model": "deepseek-flash",
                            "usage": {
                                "inputTokens": 1_000_000,
                                "cacheReadTokens": 0,
                                "outputTokens": 0,
                            }
                        }
                    }
                })
                .to_string(),
            );
        }
        write_zstd(&path, &lines);
        let bytes = std::fs::read(&path).unwrap();
        std::fs::write(&path, &bytes[..bytes.len() / 2]).unwrap();
        let calls = read_calls(&path);
        assert!(!calls.is_empty());
        assert!(calls.len() < lines.len());
    }

    #[test]
    fn cache_reuses_unchanged_files_and_reloads_changed_ones() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.v3.jsonl.zstd");
        let peak = utc_ms(2026, Month::January, 5, 2, 0);
        write_zstd(&path, &[call_line(1, 1, "deepseek-flash", 1_000_000, peak)]);
        let mut cache = FileCache::default();
        let metadata = std::fs::metadata(&path).unwrap();
        let first = cache.calls_for(&path, &metadata);
        assert_eq!(first.len(), 1);
        let sentinel = Call {
            id: "123".into(),
            time_ms: 123,
            cost: 4.5,
        };
        cache
            .files
            .get_mut(&path)
            .unwrap()
            .calls
            .push(sentinel.clone());
        let reused = cache.calls_for(&path, &metadata);
        assert_eq!(reused.last(), Some(&sentinel));
        let many: Vec<String> = (0..50)
            .map(|step| call_line(1, step, "deepseek-flash", 1_000_000, peak))
            .collect();
        write_zstd(&path, &many);
        let metadata = std::fs::metadata(&path).unwrap();
        let changed = cache.calls_for(&path, &metadata);
        assert_eq!(changed.len(), 50);
        assert!(changed.iter().all(|call| call != &sentinel));
    }

    #[test]
    fn a_failed_balance_still_reports_the_spend() {
        let spend = || {
            Some(Spend {
                today: 1.0,
                week: 2.0,
                month: 3.0,
            })
        };
        let offline = || Err("Could not reach DeepSeek".to_owned());
        let report: Value =
            serde_json::from_str(&usage_report(offline(), spend()).unwrap()).unwrap();
        assert_eq!(
            report,
            serde_json::json!({
                "balance": null,
                "balanceError": "Could not reach DeepSeek",
                "spend": {"today": 1.0, "week": 2.0, "month": 3.0},
            })
        );
        assert_eq!(usage_report(offline(), None), offline());
        let no_key = || Err(NO_KEY.to_owned());
        assert_eq!(usage_report(no_key(), None), no_key());
        let report: Value =
            serde_json::from_str(&usage_report(no_key(), spend()).unwrap()).unwrap();
        assert_eq!(report["balanceError"], "No DeepSeek key");
        assert_eq!(report["spend"]["month"], 3.0);
        let report: Value =
            serde_json::from_str(&usage_report(Ok("{\"a\":1}".into()), None).unwrap()).unwrap();
        assert_eq!(
            report,
            serde_json::json!({"balance": {"a": 1}, "balanceError": null, "spend": null})
        );
    }

    /// Reads this Mac's real logs and prints the figures. Run by hand:
    /// `cargo test --lib deepseek_usage::tests::real_logs -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_logs() {
        let month = std::env::var("DS_MONTH_MS").unwrap().parse().unwrap();
        for pass in ["cold", "cached"] {
            let started = std::time::Instant::now();
            let spend = sessions_spend(month, month, month);
            println!("{pass}: {spend:?} in {:?}", started.elapsed());
        }
    }

    #[test]
    fn deepseek_body_accepts_only_success_statuses() {
        for code in [200, 204, 299] {
            let response = ureq::Response::new(code, "test", "body").unwrap();
            assert_eq!(
                deepseek_body(response).unwrap(),
                if code == 204 { "" } else { "body" }
            );
        }
        for code in [302, 304, 401, 429, 500] {
            let response = ureq::Response::new(code, "test", "body").unwrap();
            assert_eq!(
                deepseek_body(response),
                Err(format!("DeepSeek returned {code}"))
            );
        }
    }
}
