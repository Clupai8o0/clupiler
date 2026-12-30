//! Hides the keys an added agent was given from what it prints, before any of
//! it reaches a chat, a log or a phone. The engine does the same in
//! `host/child-backend.ts`.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;

use serde_json::Value;
use url::Url;

use super::{AddedAgent, SAFE_ENV, WINDOWS_ENV};

const HIDDEN: &str = "[redacted]";
// Shorter values are words like "true", or the made-up key a local model takes ("ollama").
// Hiding them would garble ordinary text.
const MIN_LENGTH: usize = 8;
// Routing fields of the protocol. A changed one would lose the message.
const PROTOCOL_KEYS: [&str; 15] = [
    "type",
    "subtype",
    "role",
    "id",
    "uuid",
    "method",
    "event",
    "kind",
    "status",
    "jsonrpc",
    "model",
    "session_id",
    "sessionId",
    "tool_use_id",
    "parent_tool_use_id",
];

pub(crate) struct Redactor {
    /// Keys, for replies: a chat may well mention an ordinary setting.
    secret: Vec<String>,
    /// Everything the person gave this agent, for errors and stderr.
    given: Vec<String>,
}

impl Redactor {
    pub(crate) fn new(agent: &AddedAgent, env: &HashMap<OsString, OsString>) -> Self {
        let mut secret = Vec::new();
        let mut given = Vec::new();
        for (name, value) in env {
            let (name, value) = (name.to_string_lossy(), value.to_string_lossy());
            if value.is_empty() {
                continue;
            }
            let upper = name.to_ascii_uppercase();
            if ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].contains(&upper.as_str()) {
                secret.extend(proxy_secrets(&value));
            } else if !ordinary(&name) {
                given.push(value.to_string());
                let fixed = agent.vars.keys().any(|key| {
                    key == name.as_ref() || (cfg!(windows) && key.eq_ignore_ascii_case(&name))
                });
                if !fixed || secret_name(&name) {
                    secret.push(value.to_string());
                }
            }
        }
        secret.extend(argument_secrets(&agent.args));
        given.extend(secret.iter().cloned());
        Self {
            secret: needles(secret),
            given: needles(given),
        }
    }

    pub(crate) fn stdout(&self, line: String) -> String {
        if self.given.is_empty() || (!line.contains('\\') && !hit(&self.given, &line)) {
            return line;
        }
        match serde_json::from_str::<Value>(&line) {
            Ok(mut frame) if frame.is_object() => {
                // An error inside a tool's result is data; an error reply is a diagnostic.
                let reply = frame["jsonrpc"] == "2.0" && frame.get("error").is_none();
                let needles = if reply { &self.secret } else { &self.given };
                if mask_json(needles, &mut frame) {
                    frame.to_string()
                } else {
                    line
                }
            }
            _ => self.stderr(line),
        }
    }

    pub(crate) fn stderr(&self, line: String) -> String {
        // Nothing reads a log line back, so a key also goes from field names and numbers in JSON.
        let shown = if hit(&self.given, &line) {
            mask(&self.given, &line)
        } else {
            line
        };
        if shown.contains('\\') {
            let plain = unescaped(&shown);
            if hit(&self.given, &plain) {
                return one_line(&mask(&self.given, &plain));
            }
        }
        shown
    }
}

/// A line break that was written as an escape must not start a new log line.
fn one_line(text: &str) -> String {
    let mut line = String::with_capacity(text.len());
    for char in text.chars() {
        if char < ' ' {
            line.extend(char.escape_default());
        } else {
            line.push(char);
        }
    }
    line
}

/// The text with JSON escapes read, also when the line as a whole is not JSON.
fn unescaped(text: &str) -> String {
    let mut units = Vec::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('\\') {
        units.extend(rest[..at].encode_utf16());
        rest = &rest[at + 1..];
        let code = rest
            .strip_prefix('u')
            .and_then(|hex| hex.get(..4))
            .filter(|hex| hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .and_then(|hex| u16::from_str_radix(hex, 16).ok());
        let short = match rest.bytes().next() {
            Some(byte @ (b'"' | b'\\' | b'/')) => Some(byte),
            Some(b'b') => Some(0x08),
            Some(b'f') => Some(0x0c),
            Some(b'n') => Some(b'\n'),
            Some(b'r') => Some(b'\r'),
            Some(b't') => Some(b'\t'),
            _ => None,
        };
        if let Some(code) = code {
            units.push(code);
            rest = &rest[5..];
        } else if let Some(byte) = short {
            units.push(u16::from(byte));
            rest = &rest[1..];
        } else {
            units.push(u16::from(b'\\'));
        }
    }
    units.extend(rest.encode_utf16());
    String::from_utf16_lossy(&units)
}

fn hit(needles: &[String], text: &str) -> bool {
    needles.iter().any(|needle| text.contains(needle))
}

fn mask(needles: &[String], text: &str) -> String {
    needles.iter().fold(text.to_owned(), |text, needle| {
        if text.contains(needle) {
            text.replace(needle, HIDDEN)
        } else {
            text
        }
    })
}

/// Masks the strings in a JSON value and says whether any changed. JSON escapes
/// can hide a key from a plain text search, so this reads the decoded strings.
/// Routing fields stay as they are.
fn mask_json(needles: &[String], value: &mut Value) -> bool {
    match value {
        Value::String(text) if hit(needles, text) => {
            *text = mask(needles, text);
            true
        }
        // Every entry is masked, so this must not stop at the first one that changes.
        Value::Array(items) => {
            let mut changed = false;
            for item in items {
                changed |= mask_json(needles, item);
            }
            changed
        }
        Value::Object(fields) => {
            let mut changed = false;
            for (key, field) in fields {
                if !(field.is_string() && PROTOCOL_KEYS.contains(&key.as_str())) {
                    changed |= mask_json(needles, field);
                }
            }
            changed
        }
        _ => false,
    }
}

fn needles(values: Vec<String>) -> Vec<String> {
    let mut all = HashSet::new();
    for value in values {
        let escaped = Value::String(value.clone()).to_string();
        all.insert(escaped[1..escaped.len() - 1].to_owned());
        all.extend(value.lines().map(str::to_owned));
        all.insert(value);
    }
    let mut all: Vec<_> = all
        .into_iter()
        .filter(|value| value.encode_utf16().count() >= MIN_LENGTH)
        .collect();
    // Longest first, or a key that contains another would leave its tail behind.
    all.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    all
}

/// The variables every agent gets: folders and languages, not keys.
fn ordinary(name: &str) -> bool {
    let same = |known: &&str| *known == name || (cfg!(windows) && known.eq_ignore_ascii_case(name));
    SAFE_ENV.iter().any(same) || (cfg!(windows) && WINDOWS_ENV.iter().any(same))
}

fn secret_name(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let last = name.rsplit(['_', '-']).next().unwrap_or_default();
    [
        "key",
        "pass",
        "passphrase",
        "passwd",
        "credential",
        "credentials",
    ]
    .contains(&last)
        || ["apikey", "token", "secret", "password"]
            .iter()
            .any(|end| name.ends_with(end))
}

/// Someone may put a key in the command itself, as `--api-key x` or `--api-key=x`.
fn argument_secrets(args: &[String]) -> Vec<String> {
    let mut found = Vec::new();
    for (at, arg) in args.iter().enumerate() {
        let Some(flag) = arg.strip_prefix("--").or_else(|| arg.strip_prefix('-')) else {
            continue;
        };
        let (flag, value) = match flag.split_once('=') {
            Some((flag, value)) => (flag, Some(value)),
            None => (
                flag,
                args.get(at + 1)
                    .map(String::as_str)
                    .filter(|value| !value.starts_with('-')),
            ),
        };
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            if secret_name(flag) {
                found.push(value.to_owned());
            }
        }
    }
    found
}

/// A proxy address is ordinary unless it carries a name and password, which
/// network tools can also report on their own.
fn proxy_secrets(value: &str) -> Vec<String> {
    let source = if value.starts_with("//") {
        format!("http:{value}")
    } else if value.contains("://") {
        value.to_owned()
    } else {
        format!("http://{value}")
    };
    let Ok(url) = Url::parse(&source) else {
        return vec![value.to_owned()];
    };
    let password = url.password().unwrap_or_default();
    if url.username().is_empty()
        && password.is_empty()
        && url.query().is_none()
        && url.fragment().is_none()
        && matches!(url.path(), "" | "/")
    {
        return Vec::new();
    }
    let mut found = vec![
        value.to_owned(),
        url.username().to_owned(),
        password.to_owned(),
    ];
    // The URL reader may re-escape part of what was typed, so keep that form too.
    if let Some(typed) = source
        .split_once("://")
        .and_then(|(_, rest)| rest.split(['/', '?', '#']).next())
        .and_then(|host| host.rsplit_once('@'))
    {
        match typed.0.split_once(':') {
            Some((user, pass)) => found.extend([user.to_owned(), pass.to_owned()]),
            None => found.push(typed.0.to_owned()),
        }
    }
    for field in [url.username(), password] {
        if let Some(plain) = decoded(field) {
            found.push(plain);
        }
    }
    found.retain(|value| !value.is_empty());
    found
}

fn decoded(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut result = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = std::str::from_utf8(bytes.get(at + 1..at + 3)?).ok()?;
            result.push(u8::from_str_radix(hex, 16).ok()?);
            at += 3;
        } else {
            result.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(result).ok()
}

#[cfg(test)]
mod tests {
    use super::super::read_agent;
    use super::*;
    use serde_json::json;

    fn redactor(args: Value, vars: Value, env: &[(&str, &str)]) -> Redactor {
        let agent = read_agent(
            &json!({"id":"acp-example","name":"Example","command":"example",
            "args":args,"env":[],"vars":vars}),
        )
        .unwrap();
        let mut all: HashMap<OsString, OsString> =
            env.iter().map(|(k, v)| (k.into(), v.into())).collect();
        all.extend(agent.vars.iter().map(|(k, v)| (k.into(), v.into())));
        Redactor::new(&agent, &all)
    }

    #[test]
    fn a_key_is_hidden_in_replies_errors_and_stderr() {
        let hide = redactor(json!([]), json!({}), &[("MY_SERVICE", "made-up-key-1")]);
        let reply = r#"{"jsonrpc":"2.0","id":1,"result":{"text":"made-up-key-1 and more"}}"#;
        let shown: Value = serde_json::from_str(&hide.stdout(reply.into())).unwrap();
        assert_eq!(shown["result"]["text"], "[redacted] and more");
        assert_eq!(
            hide.stderr("bad key made-up-key-1".into()),
            "bad key [redacted]"
        );
        assert_eq!(
            hide.stdout("plain made-up-key-1".into()),
            "plain [redacted]"
        );
        let escaped = r#"{"jsonrpc":"2.0","result":"made\u002dup-key-1"}"#;
        assert!(hide.stdout(escaped.into()).contains(HIDDEN));
    }

    #[test]
    fn lines_without_a_key_pass_through_untouched() {
        let hide = redactor(json!([]), json!({}), &[("MY_SERVICE", "made-up-key-1")]);
        for line in [
            r#"{"jsonrpc":"2.0", "id":1.0,"result":{"b":1,"a":"x\n"}}"#,
            "not json {",
            "",
        ] {
            assert_eq!(hide.stdout(line.into()), line);
            assert_eq!(hide.stderr(line.into()), line);
        }
    }

    #[test]
    fn a_log_line_hides_a_key_in_field_names_and_numbers_too() {
        let hide = redactor(json!([]), json!({}), &[("PIN", "1234567890123")]);
        for (line, shown) in [
            (
                r#"{"1234567890123":"refused"}"#,
                r#"{"[redacted]":"refused"}"#,
            ),
            (r#"{"given":1234567890123}"#, r#"{"given":[redacted]}"#),
            (
                r#"{"1234567\u003890123":"refused"}"#,
                r#"{"[redacted]":"refused"}"#,
            ),
            (
                r#"{"n":1234567890123,"id":"1234567\u003890123"}"#,
                r#"{"n":[redacted],"id":"[redacted]"}"#,
            ),
            (
                r#"{"id":"1234567\u003890123","say":"\u000aFAKE\tx"}"#,
                r#"{"id":"[redacted]","say":"\nFAKE\tx"}"#,
            ),
            (
                r#"refused "1234567\u003890123" in C:\work\u12"#,
                r#"refused "[redacted]" in C:\work\u12"#,
            ),
        ] {
            assert_eq!(hide.stderr(line.into()), shown);
        }
    }

    #[test]
    fn a_key_with_a_tab_is_hidden_however_a_log_line_writes_it() {
        let hide = redactor(json!([]), json!({}), &[("KEY", "abcd\t\u{c}efgh")]);
        for line in [
            r#""abcd\t\fefgh""#,
            r#""abcd\u0009\fefgh""#,
            r#""\u0061bcd\t\u000Cefgh""#,
            "\"abcd\t\u{c}efgh\"",
        ] {
            assert_eq!(hide.stderr(line.into()), r#""[redacted]""#);
        }
        for odd in [r"\", r"\u", r"\u00é9", r"\ud83d", r"é\"] {
            assert_eq!(hide.stderr(odd.into()), odd);
        }
    }

    #[test]
    fn a_routing_field_keeps_its_value() {
        let hide = redactor(json!([]), json!({}), &[("MY_SERVICE", "session-12345")]);
        let line =
            r#"{"jsonrpc":"2.0","params":{"sessionId":"session-12345","text":"session-12345"}}"#;
        let shown: Value = serde_json::from_str(&hide.stdout(line.into())).unwrap();
        assert_eq!(shown["params"]["sessionId"], "session-12345");
        assert_eq!(shown["params"]["text"], HIDDEN);
        let log = r#"{"level":"error","id":"session-12345","status":"bad session-12345"}"#;
        let shown: Value = serde_json::from_str(&hide.stderr(log.into())).unwrap();
        assert_eq!(shown["id"], HIDDEN);
        assert_eq!(shown["status"], format!("bad {HIDDEN}"));
    }

    #[test]
    fn an_ordinary_setting_shows_in_replies_and_hides_in_errors() {
        let hide = redactor(
            json!([]),
            json!({"MODEL_NAME":"example-model","EXAMPLE_TOKEN":"made-up-token"}),
            &[("HOME", "/Users/example")],
        );
        let reply = |text: &str| json!({"jsonrpc":"2.0","result":text}).to_string();
        assert!(hide
            .stdout(reply("example-model"))
            .contains("example-model"));
        assert!(hide.stdout(reply("made-up-token")).contains(HIDDEN));
        assert_eq!(hide.stderr("no example-model".into()), "no [redacted]");
        let failed = json!({"jsonrpc":"2.0","error":{"message":"no example-model"}}).to_string();
        assert!(hide.stdout(failed).contains(HIDDEN));
        // A folder every program knows is what makes an error useful.
        assert_eq!(
            hide.stderr("missing /Users/example/x".into()),
            "missing /Users/example/x"
        );
    }

    #[test]
    fn keys_in_the_command_are_hidden_but_other_arguments_are_not() {
        let hide = redactor(
            json!([
                "--api-key",
                "made-up-key-1",
                "--token=made-up-key-2",
                "--model",
                "example-model",
                "--key",
                "--verbose-output",
                "--token-limit",
                "100000000"
            ]),
            json!({}),
            &[],
        );
        let line = "made-up-key-1 made-up-key-2 example-model --verbose-output 100000000";
        assert_eq!(
            hide.stderr(line.into()),
            "[redacted] [redacted] example-model --verbose-output 100000000"
        );
    }

    #[test]
    fn only_a_proxy_with_a_login_is_hidden() {
        let hide = redactor(
            json!([]),
            json!({}),
            &[
                (
                    "HTTPS_PROXY",
                    "http://some-user:p%40ssword1@proxy.example:8080",
                ),
                ("HTTP_PROXY", "http://proxy.example:8080"),
            ],
        );
        for secret in [
            "http://some-user:p%40ssword1@proxy.example:8080",
            "some-user",
            "p%40ssword1",
            "p@ssword1",
        ] {
            assert_eq!(
                hide.stderr(format!("x {secret}")),
                "x [redacted]",
                "{secret}"
            );
        }
        let open = "http://proxy.example:8080";
        assert_eq!(hide.stderr(open.into()), open);
    }

    #[test]
    fn a_longer_key_and_each_line_of_a_key_are_hidden_whole() {
        let hide = redactor(
            json!([]),
            json!({}),
            &[
                ("ONE", "made-up-key"),
                ("TWO", "made-up-key-longer"),
                ("PEM", "first-line-1\nsecond-line-2"),
                ("SHORT", "true"),
            ],
        );
        assert_eq!(hide.stderr("made-up-key-longer".into()), HIDDEN);
        assert_eq!(
            hide.stderr("at second-line-2: true".into()),
            "at [redacted]: true"
        );
    }
}
