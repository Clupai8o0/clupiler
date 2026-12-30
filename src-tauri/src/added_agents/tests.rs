use super::*;
use serde_json::json;
use std::fs;
use tempfile::tempdir;

pub(super) fn example() -> Value {
    json!({"id":"acp-example","name":" Example ","command":"example","args":["--acp"],"env":["API_KEY","API_KEY"]})
}

pub(super) fn mark_managed(program: &Path, id: &str, version: &str) {
    use sha2::Digest;
    let hash = format!("{:x}", sha2::Sha256::digest(fs::read(program).unwrap()));
    let value = json!({"id":id,"version":version,"archive":"https://example.org/program","checksum":hash,
        "command":program.file_name().unwrap().to_str().unwrap(),"program":hash});
    store::atomic_write(
        &program.parent().unwrap().join(".clupiler-install.json"),
        &serde_json::to_vec(&value).unwrap(),
    )
    .unwrap();
}

#[test]
fn validation_matches_the_form_and_its_sentences() {
    let agent = read_agent(&example()).unwrap();
    assert_eq!(agent.name, "Example");
    assert_eq!(agent.env, ["API_KEY"]);
    let cases = [
        ("id", json!("claude"), "This agent has no usable id"),
        (
            "name",
            json!(" "),
            "Give the agent a name of up to 60 characters",
        ),
        (
            "name",
            json!("a".repeat(61)),
            "Give the agent a name of up to 60 characters",
        ),
        (
            "name",
            json!("x\n"),
            "Give the agent a name of up to 60 characters",
        ),
        (
            "command",
            json!("./local"),
            "The command must be a full path or a program's name",
        ),
        (
            "command",
            json!("program --arg"),
            "The command must be a full path or a program's name",
        ),
        (
            "command",
            json!(""),
            "The command must be a full path or a program's name",
        ),
        (
            "args",
            json!(["x".repeat(1001)]),
            "The command has too many or unreadable arguments",
        ),
        (
            "args",
            json!(vec!["x"; 41]),
            "The command has too many or unreadable arguments",
        ),
        (
            "args",
            json!([false]),
            "The command has too many or unreadable arguments",
        ),
        (
            "args",
            json!(["\u{7f}"]),
            "The command has too many or unreadable arguments",
        ),
        (
            "env",
            json!(["MONOCODE_TOKEN"]),
            "One of the environment variable names can't be used",
        ),
        (
            "env",
            json!(vec!["X"; 21]),
            "One of the environment variable names can't be used",
        ),
        (
            "env",
            json!(null),
            "One of the environment variable names can't be used",
        ),
        (
            "vars",
            json!({"NODE_OPTIONS":"x"}),
            "One of the agent's settings can't be used",
        ),
        (
            "vars",
            json!({"KEY":false}),
            "One of the agent's settings can't be used",
        ),
        (
            "vars",
            json!(null),
            "One of the agent's settings can't be used",
        ),
        (
            "registry",
            json!(null),
            "This agent's registry entry is unreadable",
        ),
        (
            "registry",
            json!({"id":"x"}),
            "This agent's registry entry is unreadable",
        ),
    ];
    for (key, value, error) in cases {
        let mut input = example();
        input[key] = value;
        assert_eq!(read_agent(&input).unwrap_err(), error, "{key}");
    }
    for field in ["id", "name", "command", "args", "env"] {
        let mut input = example();
        input.as_object_mut().unwrap().remove(field);
        assert!(read_agent(&input).is_err(), "{field}");
    }
    for command in [
        "~/bin/agent",
        "/usr/bin/agent",
        r"C:\bin\agent.exe",
        r"\root\agent",
        "a.b_c+d-e",
    ] {
        let mut value = example();
        value["command"] = json!(command);
        assert!(read_agent(&value).is_ok(), "{command}");
    }
    for bad in [
        "acp-",
        "acp--a",
        "acp-a-",
        "acp-A",
        "acp-a/b",
        &format!("acp-{}", "a".repeat(49)),
    ] {
        assert!(!is_added_harness(bad), "{bad}");
    }
    assert!(is_added_harness(&format!("acp-{}", "a".repeat(48))));
    for bad in [
        "MONOCODE_TOKEN",
        "clupiler_key",
        "OP_SERVICE_ACCOUNT_TOKEN",
        "DyLd_X",
        "LD_PRELOAD",
        "NODE_OPTIONS",
        "1BAD",
        "A-B",
        "",
    ] {
        assert!(!env_allowed(bad), "{bad}");
    }
    assert!(env_allowed(&"A".repeat(100)));
    assert!(!env_allowed(&"A".repeat(101)));
    let mut input = example();
    input["name"] = json!("😀".repeat(31));
    assert!(read_agent(&input).is_err());
    input = example();
    input["name"] = json!("\u{feff}");
    assert!(read_agent(&input).is_err());
    input["name"] = json!("\u{85}");
    assert_eq!(read_agent(&input).unwrap().name, "\u{85}");
    input = example();
    input["vars"] = json!([]);
    input["registry"] = json!({"id":"","version":""});
    assert!(read_agent(&input).is_ok());
}

#[test]
fn store_saves_replaces_limits_and_preserves_damaged_files() {
    let dir = tempdir().unwrap();
    let first = read_agent(&example()).unwrap();
    assert!(store::load(dir.path()).unwrap().is_empty());
    assert_eq!(
        store::save(dir.path(), first.clone()).unwrap(),
        std::slice::from_ref(&first)
    );
    let mut replacement = first.clone();
    replacement.name = "Changed".into();
    assert_eq!(
        store::save(dir.path(), replacement.clone()).unwrap(),
        [replacement]
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(dir.path().join("agents.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    assert!(store::remove(dir.path(), &first.id).unwrap().is_empty());
    for n in 0..50 {
        let mut agent = first.clone();
        agent.id = format!("acp-{n}");
        store::save(dir.path(), agent).unwrap();
    }
    assert!(store::save(dir.path(), first.clone()).is_err());
    let path = dir.path().join("agents.json");
    for damaged in [
        "{",
        r#"{"version":2,"agents":[]}"#,
        r#"{"version":1,"agents":[{}]}"#,
        "[]",
    ] {
        fs::write(&path, damaged).unwrap();
        assert!(store::load(dir.path()).is_err());
        assert!(store::save(dir.path(), first.clone()).is_err());
        assert!(store::remove(dir.path(), "acp-example").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), damaged);
    }
}

#[test]
fn removal_keeps_a_shared_install_until_its_last_user() {
    let dir = tempdir().unwrap();
    let installed = dir.path().join("agents/example/1.0.0");
    fs::create_dir_all(&installed).unwrap();
    let program = installed.join("program");
    fs::write(&program, "fixture").unwrap();
    mark_managed(&program, "example", "1.0.0");
    let mut first = read_agent(&example()).unwrap();
    first.command = program.to_string_lossy().into_owned();
    first.registry = Some(RegistrySource {
        id: "example".into(),
        version: "1.0.0".into(),
    });
    let mut other = first.clone();
    other.id = "acp-other".into();
    store::save(dir.path(), first.clone()).unwrap();
    store::save(dir.path(), other.clone()).unwrap();
    store::remove(dir.path(), &first.id).unwrap();
    assert!(program.exists());
    store::remove(dir.path(), &other.id).unwrap();
    assert!(!installed.exists());
}

#[test]
fn environment_starts_empty_and_only_shares_safe_or_named_values() {
    let mut agent = read_agent(&example()).unwrap();
    agent.env.extend([
        "MONOCODE_SECRET".into(),
        "clupiler_secret".into(),
        "SSH_AUTH_SOCK".into(),
    ]);
    agent.vars = BTreeMap::from([
        ("PLAIN".into(), "on".into()),
        ("CLUPILER_BAD".into(), "bad".into()),
    ]);
    let source = HashMap::from([
        ("HOME", "/fixture"),
        ("PATH", "old"),
        ("API_KEY", "fixture-key"),
        ("OTHER_KEY", "hidden"),
        ("MONOCODE_SECRET", "hidden"),
        ("clupiler_secret", "hidden"),
        ("SSH_AUTH_SOCK", "hidden"),
        ("LC_TIME", "C"),
        ("LC_SERVICE_TOKEN", "hidden"),
        ("HTTPS_PROXY", "proxy"),
        ("SystemRoot", "windows"),
        ("NODE_OPTIONS", "hidden"),
    ])
    .into_iter()
    .map(|(k, v)| (OsString::from(k), OsString::from(v)))
    .collect();
    let env = environment(&agent, &source, "/safe", false);
    for name in [
        "MONOCODE_SECRET",
        "clupiler_secret",
        "SSH_AUTH_SOCK",
        "OTHER_KEY",
        "LC_SERVICE_TOKEN",
        "SystemRoot",
        "NODE_OPTIONS",
    ] {
        assert!(!env.contains_key(std::ffi::OsStr::new(name)), "{name}");
    }
    for name in ["HOME", "API_KEY", "LC_TIME", "HTTPS_PROXY", "PLAIN"] {
        assert!(env.contains_key(std::ffi::OsStr::new(name)), "{name}");
    }
    assert_eq!(env[std::ffi::OsStr::new("PATH")], "/safe");
    assert!(environment(&agent, &source, "/safe", true)
        .contains_key(std::ffi::OsStr::new("SYSTEMROOT")));
}

pub(super) fn executable(path: &Path) {
    fs::write(path, "#!/bin/sh\nprintf 'ready\\n'\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[test]
fn smoke_resolution_never_falls_back_or_follows_an_outside_link() {
    let dir = tempdir().unwrap();
    let fake = dir.path().join("fake");
    fs::create_dir(&fake).unwrap();
    let name = if cfg!(windows) {
        "program.exe"
    } else {
        "program"
    };
    let program = fake.join(name);
    executable(&program);
    let lookup = || panic!("must not search the real computer");
    assert!(resolve_from(name, Some(Some(fake.clone())), lookup).is_some());
    assert!(resolve_from("missing", Some(Some(fake.clone())), lookup).is_none());
    assert!(resolve_from(name, Some(None), lookup).is_none());
    let outside = dir.path().join(name);
    executable(&outside);
    assert!(resolve_from(outside.to_str().unwrap(), Some(Some(fake.clone())), lookup).is_none());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, fake.join("escape")).unwrap();
        assert!(resolve_from("escape", Some(Some(fake)), lookup).is_none());
    }
    assert!(agents_check(vec!["missing".into(); 101]).is_err());
}

fn fixture() -> Value {
    let checksum = "ab".repeat(32);
    json!({"agents":[
        {"id":"binary","name":" Binary\n ","version":"1.2.3","description":"a".repeat(400),"website":"javascript:bad","repository":"https://example.org/repo",
         "distribution":{"binary":{"test-platform":{"archive":"https://example.org/agent.tar.gz","cmd":"./bin/agent","sha256":checksum,"args":["--acp"],"env":{"PLAIN":"on"}}}}},
        {"id":"node","name":"Node","version":"2.3.4","distribution":{"npx":{"package":"@scope/name","args":[]}}},
        {"id":"python","name":"Python","version":"1.2.3","distribution":{"uvx":{"package":"package==1.2.3","args":[]}}},
        {"id":"unchecked","name":"Unchecked","version":"1.0.0","distribution":{"binary":{"test-platform":{"archive":"https://example.org/a","cmd":"a"}}}},
        {"id":"other","name":"Other","version":"1.0.0","distribution":{"binary":{"different-platform":{"archive":"https://example.org/a","cmd":"a","sha256":checksum}}}},
        {"id":"range","name":"Range","version":"1.0.0","distribution":{"npx":{"package":"thing@^1.0.0"}}},
        {"id":"bad-env","name":"Bad settings","version":"1.0.0","distribution":{"npx":{"package":"thing@1.0.0","env":{"MONOCODE_KEY":"fixture"}}}},
        {"id":"fallback","name":"Fallback","version":"1.0.0","distribution":{"binary":{},"npx":{"package":"thing@1.0.0"},"uvx":{"package":"thing==1.0.0"}}},
        {"id":"../escape","name":"Escape","version":"1.0.0","distribution":{"npx":{"package":"thing@1.0.0"}}},
        null, {"id":"broken"}
    ]})
}

#[test]
fn registry_parses_each_kind_skips_broken_entries_and_disables_unsafe_ones() {
    let list = registry::parse(&serde_json::to_vec(&fixture()).unwrap(), "test-platform").unwrap();
    assert_eq!(list.len(), 8);
    let agent = |id: &str| list.iter().find(|a| a.id == id).unwrap();
    assert_eq!(agent("binary").kind, "binary");
    assert!(agent("binary").installable);
    assert_eq!(agent("binary").name, "Binary");
    assert_eq!(agent("binary").description.len(), 300);
    assert!(agent("binary").website.is_none());
    assert!(agent("binary").repository.is_some());
    assert_eq!(agent("node").package.as_deref(), Some("@scope/name@2.3.4"));
    assert_eq!(agent("python").kind, "uvx");
    assert_eq!(agent("fallback").kind, "npx");
    for id in ["unchecked", "other", "range", "bad-env"] {
        assert!(!agent(id).installable, "{id}");
        assert!(agent(id).reason.is_some());
    }
    for package in [
        "thing@latest",
        "thing@*",
        "thing@~1.2.3",
        "thing@1",
        "thing@1.2.3-a..b",
        "thing@1.2.3-01",
        "thing@01.2.3",
        "thing@9007199254740992.1.2",
        "thing@1.2.3+build..one",
        "--bad@1.2.3",
        "https://example.org/a@1.2.3",
    ] {
        let value = json!({"agents":[{"id":"x","name":"X","version":"1.2.3","distribution":{"npx":{"package":package}}}]});
        assert!(
            !registry::parse(&serde_json::to_vec(&value).unwrap(), "test").unwrap()[0].installable,
            "{package}"
        );
    }
}

#[test]
fn registry_accounts_for_the_package_runner_arguments() {
    let entry = json!({"agents":[{"id":"bad-fallback","name":"Example","version":"1.2.3","distribution":{
        "binary":{"other-platform":{"env":{"NODE_OPTIONS":"fixture"}}},"npx":{"package":"example@1.2.3"}}}]});
    assert!(!registry::parse(&serde_json::to_vec(&entry).unwrap(), "test").unwrap()[0].installable);
    let entry = json!({"agents":[{"id":"emoji","name":"😀".repeat(40),"version":"1.2.3","distribution":{"npx":{"package":"example@1.2.3"}}}]});
    let parsed = registry::parse(&serde_json::to_vec(&entry).unwrap(), "test").unwrap();
    assert_eq!(parsed[0].name, "😀".repeat(30));
    let entry = json!({"agents":[{"id":"python-at","name":"Python","version":"1.2.3","distribution":{"uvx":{"package":"example@1.2.3"}}}]});
    let parsed = registry::parse(&serde_json::to_vec(&entry).unwrap(), "test").unwrap();
    assert_eq!(parsed[0].package.as_deref(), Some("example==1.2.3"));
    let entry = json!({"agents":[{"id":"bad-python","name":"Python","version":"1.2.3","distribution":{"uvx":{"package":"example==1.2.latest"}}}]});
    assert!(!registry::parse(&serde_json::to_vec(&entry).unwrap(), "test").unwrap()[0].installable);
    for (kind, count, accepted) in [
        ("npx", 38, true),
        ("npx", 39, false),
        ("uvx", 39, true),
        ("uvx", 40, false),
    ] {
        let package = if kind == "npx" {
            "example@1.2.3"
        } else {
            "example==1.2.3"
        };
        let entry = json!({"agents":[{"id":"example","name":"Example","version":"1.2.3","distribution":{kind:{"package":package,"args":vec!["x";count]}}}]});
        let parsed = registry::parse(&serde_json::to_vec(&entry).unwrap(), "test").unwrap();
        assert_eq!(parsed[0].installable, accepted, "{kind} {count}");
    }
}

#[test]
fn a_finder_launch_gets_the_named_variables_only_the_shell_sets() {
    let mut value = example();
    value["env"] = json!([
        "API_KEY",
        "SET_KEY",
        "BLANK_KEY",
        "FIXED_KEY",
        "NOWHERE_KEY"
    ]);
    value["vars"] = json!({"FIXED_KEY":"fixed"});
    let agent = read_agent(&value).unwrap();
    let mut source: HashMap<OsString, OsString> = HashMap::from([
        ("SET_KEY".into(), "process".into()),
        ("BLANK_KEY".into(), "".into()),
        ("HOME".into(), "/home/set".into()),
    ]);
    let asked = std::cell::RefCell::new(Vec::new());
    fill_missing(
        &mut source,
        &agent,
        vec![
            ("HOME", "/home/guess".into()),
            ("LANG", "en_US.UTF-8".into()),
        ],
        |name| {
            asked.borrow_mut().push(name.to_owned());
            (name != "NOWHERE_KEY").then(|| "shell".into())
        },
    );
    let env = environment(&agent, &source, "/safe", false);
    let at = |name: &str| env.get(std::ffi::OsStr::new(name)).and_then(|v| v.to_str());
    assert_eq!(at("API_KEY"), Some("shell"));
    assert_eq!(at("BLANK_KEY"), Some("shell"));
    assert_eq!(at("SET_KEY"), Some("process"));
    assert_eq!(at("FIXED_KEY"), Some("fixed"));
    assert_eq!(at("NOWHERE_KEY"), None);
    assert_eq!(at("HOME"), Some("/home/set"));
    assert_eq!(at("LANG"), Some("en_US.UTF-8"));
    // Nothing else in the shell is looked at.
    assert_eq!(*asked.borrow(), ["API_KEY", "BLANK_KEY", "NOWHERE_KEY"]);
}

#[test]
fn windows_environment_matches_names_and_fixed_values_without_case() {
    let source = HashMap::from([
        ("Api_Key".into(), "fixture".into()),
        ("Path".into(), "old".into()),
        ("SystemRoot".into(), "windows".into()),
    ]);
    let mut agent = read_agent(&example()).unwrap();
    let env = environment(&agent, &source, "/safe", true);
    assert_eq!(env[std::ffi::OsStr::new("API_KEY")], "fixture");
    assert_eq!(env[std::ffi::OsStr::new("PATH")], "/safe");
    agent.vars.insert("api_key".into(), "fixed".into());
    let env = environment(&agent, &source, "/safe", true);
    assert_eq!(env[std::ffi::OsStr::new("API_KEY")], "fixed");
    assert!(!env.contains_key(std::ffi::OsStr::new("Api_Key")));
}

#[cfg(unix)]
#[test]
fn resolution_preserves_launcher_symlinks_and_rejects_foreign_paths() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("multicall");
    executable(&target);
    let link = dir.path().join("agent");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    assert_eq!(
        resolve_from(link.to_str().unwrap(), None, || None),
        Some(link)
    );
    assert!(resolve_from("C:/bin/agent", None, || panic!("full path")).is_none());
    assert!(resolve_from(r"\bin\agent", None, || panic!("full path")).is_none());
}

#[test]
fn registry_cache_uses_its_original_time_on_failure() {
    let dir = tempdir().unwrap();
    let bytes = serde_json::to_vec(&fixture()).unwrap();
    let first = registry::list_with(dir.path(), false, || Ok(bytes)).unwrap();
    let cached =
        registry::list_with(dir.path(), false, || panic!("fresh cache should be used")).unwrap();
    assert_eq!(first.at, cached.at);
    let stale = registry::list_with(dir.path(), true, || Err("offline".into())).unwrap();
    assert_eq!(stale.at, cached.at);
    assert!(
        registry::list_with(tempdir().unwrap().path(), true, || Err("offline".into())).is_err()
    );
    let bad = registry::list_with(dir.path(), true, || Ok(b"broken".to_vec())).unwrap();
    assert_eq!(bad.at, first.at);
}
