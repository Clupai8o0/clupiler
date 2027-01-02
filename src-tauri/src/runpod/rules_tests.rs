use super::*;
use crate::runpod::types::{
    CpuOffer, GpuChoice, Phase, Place, PlaceStock, PodKind, PodRecord, Quote, Run, Setup, Stock,
    StopReason,
};

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| (*item).to_string()).collect()
}

fn gpu_choice(id: &str, count: u32) -> GpuChoice {
    GpuChoice {
        id: id.into(),
        count,
        args: Vec::new(),
    }
}

fn setup() -> Setup {
    Setup {
        kind: Kind::Text,
        id: String::new(),
        name: "My setup".into(),
        model: "owner/model-1".into(),
        revision: String::new(),
        context_tokens: 8192,
        args: Vec::new(),
        gpus: vec![gpu_choice("gpu-1", 2)],
        volume_gb: 250,
        temporary: false,
        max_minutes: 120,
        quiet_minutes: 15,
        limit_usd: 10.0,
    }
}

fn full_revision() -> String {
    "0123456789abcdef0123456789abcdef01234567".into()
}

fn pod(
    name: &str,
    id: Option<&str>,
    kind: PodKind,
    asked_at: i64,
    ended_at: Option<i64>,
    rate: f64,
) -> PodRecord {
    PodRecord {
        name: name.into(),
        id: id.map(str::to_string),
        kind,
        asked_at,
        tried_at: 0,
        ended_at,
        rate,
        stop_at: None,
        paid: 0.0,
        rate_from: None,
        late: false,
        confirmed: false,
    }
}

fn place(
    id: &str,
    volumes: bool,
    volume_gb_month: f64,
    gpus: Vec<PlaceStock>,
    cpus: Vec<PlaceStock>,
) -> Place {
    Place {
        id: id.into(),
        name: format!("Place {id}"),
        volumes,
        volume_gb_month,
        disk_gb_month: 0.1,
        gpus,
        cpus,
    }
}

fn ps(id: &str, stock: Stock) -> PlaceStock {
    PlaceStock {
        id: id.into(),
        stock,
    }
}

fn cpu_offer(id: &str, price: f64, max_disk_gb_per_vcpu: f64) -> CpuOffer {
    CpuOffer {
        id: id.into(),
        name: format!("CPU {id}"),
        price_vcpu_hour: price,
        max_disk_gb_per_vcpu,
    }
}

fn run_with_phase(phase: Phase) -> Run {
    let setup = setup();
    let quote = Quote {
        id: "quote-1".into(),
        chat: None,
        made_at: 0,
        expires_at: 600,
        setup,
        gpu_index: 0,
        gpu_name: "GPU".into(),
        gpu_memory_gb: 80,
        stock: Stock::High,
        data_center: "dc1".into(),
        model_bytes: 1_000_000,
        images: false,
        volume_id: None,
        needs_download: true,
        gpu_hour: 1.0,
        disk_hour: 0.1,
        download_hour: 0.2,
        storage_month: 1.0,
        ready_minutes: (5, 10),
        estimate_usd: 2.0,
        limit_usd: 10.0,
        limit_minutes: 60,
        warnings: Vec::new(),
    };
    let mut run = Run::new("run-1".into(), quote, 0);
    run.end_by = 3600;
    run.set_phase(phase, 0);
    run
}

fn run_with_pods(phase: Phase, pods: Vec<PodRecord>) -> Run {
    let mut run = run_with_phase(phase);
    run.pods = pods;
    run
}

fn metrics(running: f64, waiting: f64, generated: f64, prompted: f64) -> Metrics {
    Metrics {
        newest: None,
        running,
        waiting,
        generated,
        prompted,
        cache: None,
        known: true,
    }
}

#[test]
fn old_saved_setups_and_runs_still_use_storage() {
    let run = run_with_phase(Phase::Storage);
    let mut saved = serde_json::json!({"setups": [run.quote.setup], "run": run});
    for setup in ["/setups/0", "/run/quote/setup"] {
        let fields = saved.pointer_mut(setup).unwrap().as_object_mut().unwrap();
        fields.remove("temporary");
        fields.remove("kind");
    }
    let store = crate::runpod::store::decode(&serde_json::to_vec(&saved).unwrap()).unwrap();
    assert!(!store.setups[0].temporary);
    assert_eq!(store.setups[0].kind, Kind::Text);
    assert_eq!(store.runs[0].quote.setup.kind, Kind::Text);
    assert!(!store.runs[0].quote.setup.temporary);
}

#[test]
fn old_cards_and_runs_have_no_chat_or_loading_readings() {
    let mut saved = serde_json::to_value(run_with_phase(Phase::Loading)).unwrap();
    for field in [
        "chat", "steps", "loaded", "warming", "agentUsd", "budgetId", "told",
    ] {
        saved.as_object_mut().unwrap().remove(field).unwrap();
    }
    saved["quote"]
        .as_object_mut()
        .unwrap()
        .remove("chat")
        .unwrap();
    let file = serde_json::json!({"quote": saved["quote"], "run": saved, "past": [saved]});
    let store = crate::runpod::store::decode(&serde_json::to_vec(&file).unwrap()).unwrap();
    let saved = serde_json::to_value(&store).unwrap();
    assert!(saved.get("quote").is_none());
    assert_eq!(saved["quotes"], serde_json::json!([]));
    assert_eq!(saved["asks"], serde_json::json!([]));
    assert_eq!(saved["budget"], serde_json::Value::Null);
    for run in [&store.runs[0], &store.past[0]] {
        assert_eq!(run.chat, None);
        assert_eq!(run.agent_usd, 0.0);
        assert_eq!(run.budget_id, None);
        assert!(!run.told);
        assert_eq!(run.quote.chat, None);
        assert!(run.steps.is_empty());
        assert_eq!(run.loaded, None);
        assert!(!run.warming);
    }
}

fn budget() -> Budget {
    Budget {
        id: "new".into(),
        account: "mine".into(),
        amount_usd: 25.0,
        settled_usd: 1.05,
        set_at: 42,
    }
}

#[test]
fn budget_counts_reservations_then_only_the_agents_share_and_any_overspend() {
    let mut run = run_with_phase(Phase::Stopping);
    run.budget_id = Some("new".into());
    run.agent_usd = 3.20;
    let mut past = run.clone();
    past.set_phase(Phase::Stopped, 1);
    past.spent_usd = 6.79;
    let mut other = past.clone();
    other.budget_id = Some("old".into());
    other.spent_usd = 50.0;
    let view = budget_view(&budget(), [&run, &past, &other]).unwrap();
    assert_eq!((view.used_usd, view.left_usd), (4.25, 20.75));
    past.spent_usd = 7.80;
    assert_eq!(budget_view(&budget(), [&past]).unwrap().used_usd, 2.05);
    run.set_phase(Phase::Failed, 2);
    run.spent_usd = 11.001;
    let view = budget_view(&budget(), [&run, &past]).unwrap();
    assert_eq!((view.used_usd, view.left_usd), (6.26, 18.74));
    run.spent_usd = 40.0;
    let view = budget_view(&budget(), [&run]).unwrap();
    assert_eq!((view.used_usd, view.left_usd), (34.25, 0.0));
}

#[test]
fn budget_rounds_once_after_adding_subcent_costs_and_never_gives_a_fraction_away() {
    let mut run = run_with_phase(Phase::Stopped);
    run.budget_id = Some("new".into());
    run.agent_usd = run.limit_usd;
    run.spent_usd = 0.004;
    let view = budget_view(&budget(), [&run, &run]).unwrap();
    assert_eq!((view.used_usd, view.left_usd), (1.06, 23.94));
    run.spent_usd = 0.000000000001;
    assert_eq!(budget_view(&budget(), [&run]).unwrap().left_usd, 23.94);
    run.spent_usd = 0.07;
    assert_eq!(budget_view(&budget(), [&run]).unwrap().used_usd, 1.12);
    // Three 20-minute runs at a dollar an hour cost one dollar altogether.
    run.spent_usd = 1.0 / 3.0;
    let view = budget_view(&budget(), [&run, &run, &run]).unwrap();
    assert_eq!((view.used_usd, view.left_usd), (2.05, 22.95));
    let mut past = budget();
    past.settled_usd = settle(&past, &run).unwrap();
    assert_eq!(budget_view(&past, [&run, &run]).unwrap(), view);
}

#[test]
fn invalid_budget_numbers_never_buy_a_run() {
    let mut run = run_with_phase(Phase::Ready);
    run.budget_id = Some("new".into());
    for bad in [-1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let invalid = Budget {
            settled_usd: bad,
            ..budget()
        };
        assert!(budget_view(&invalid, [&run]).is_err());
        for invalid in [
            Run {
                spent_usd: bad,
                ..run.clone()
            },
            Run {
                limit_usd: bad,
                ..run.clone()
            },
            Run {
                agent_usd: bad,
                ..run.clone()
            },
        ] {
            assert!(budget_view(&budget(), [&invalid]).is_err());
        }
    }
    run.agent_usd = run.limit_usd + 0.01;
    assert!(budget_view(&budget(), [&run]).is_err());
}

#[test]
fn only_a_chat_of_one_to_two_hundred_characters_goes_on_a_card() {
    assert!(check_chat(None).is_ok());
    assert!(check_chat(Some("")).is_err());
    assert!(check_chat(Some("a")).is_ok());
    let chat = "é".repeat(200);
    assert!(check_chat(Some(&chat)).is_ok());
    assert!(check_chat(Some(&"é".repeat(201))).is_err());
    let mut quote = run_with_phase(Phase::Storage).quote;
    quote.chat = Some(chat.clone());
    assert_eq!(Run::new("r".into(), quote, 0).chat, Some(chat));
}

#[test]
fn only_the_last_32_steps_are_kept() {
    let mut run = run_with_phase(Phase::WaitingGpu);
    for at in 1..=40 {
        run.set_phase(Phase::Queued, at);
        run.set_phase(Phase::NoStock, at);
        run.set_phase(Phase::WaitingGpu, at);
    }
    assert_eq!(run.steps.len(), 32);
    assert_eq!(run.steps[0].at, 25);
    assert_eq!(run.steps.last().unwrap().at, 40);
    assert!(run.steps.windows(2).all(|s| s[0].step != s[1].step));
}

#[test]
fn picture_setups_pin_every_choice_and_allow_no_text_settings() {
    let setup = crate::runpod::pictures::first_setup();
    assert!(check_setup(&setup).is_ok());
    assert!(check_choices(&setup).is_ok());
    assert_eq!(setup.gpus.len(), 4);
    for change in [
        |s: &mut Setup| s.model = "other/repo".into(),
        |s: &mut Setup| s.revision.clear(),
        |s: &mut Setup| s.revision = full_revision(),
        |s: &mut Setup| s.gpus[3].count = 2,
        |s: &mut Setup| s.args.push("--enforce-eager".into()),
        |s: &mut Setup| s.gpus[2].args.push("--enforce-eager".into()),
        |s: &mut Setup| s.context_tokens = 2048,
        |s: &mut Setup| s.limit_usd = 0.0,
    ] {
        let mut bad = setup.clone();
        change(&mut bad);
        assert!(check_setup(&bad).is_err(), "{bad:?}");
    }
}

#[test]
fn setup_accepts_a_good_setup_and_boundaries() {
    assert!(check_setup(&setup()).is_ok());

    let mut s = setup();
    s.name = "x".repeat(60);
    s.model = "Owner_1/model.2-name".into();
    s.revision = full_revision();
    s.context_tokens = 1_048_576;
    s.gpus = vec![gpu_choice("g", 8)];
    s.volume_gb = 4000;
    s.max_minutes = 1440;
    s.quiet_minutes = 120;
    s.limit_usd = 500.0;
    assert!(check_setup(&s).is_ok());

    let mut s = setup();
    s.name = "x".into();
    s.context_tokens = 2048;
    s.volume_gb = 10;
    s.max_minutes = 15;
    s.quiet_minutes = 5;
    s.limit_usd = 0.50;
    assert!(check_setup(&s).is_ok());
}

#[test]
fn setup_rejects_bad_names() {
    let mut s = setup();
    s.name = String::new();
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.name = "x".repeat(61);
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.name = "bad\nname".into();
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.name = "bad\tname".into();
    assert!(check_setup(&s).is_err());
}

#[test]
fn setup_rejects_bad_models() {
    for model in [
        "",
        "noslash",
        "/name",
        "owner/",
        "owner/name/extra",
        "owner/..",
        "../name",
        "owner/name with space",
        "owner/name?x",
        "owner/näme",
    ] {
        let mut s = setup();
        s.model = model.into();
        assert!(check_setup(&s).is_err(), "{model}");
    }
}

#[test]
fn setup_rejects_bad_revisions() {
    let mut s = setup();
    s.revision = "a".repeat(39);
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.revision = "g".repeat(40);
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.revision = full_revision().to_uppercase();
    assert!(check_setup(&s).is_err());
}

#[test]
fn setup_rejects_bad_context() {
    let mut s = setup();
    s.context_tokens = 2047;
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.context_tokens = 1_048_577;
    assert!(check_setup(&s).is_err());
}

#[test]
fn setup_checks_gpu_choices() {
    let mut s = setup();
    s.gpus = Vec::new();
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.gpus = vec![gpu_choice("gpu-1", 1); 5];
    assert!(check_setup(&s).is_err());

    for count in [1u32, 2, 4, 8] {
        let mut s = setup();
        s.gpus[0].count = count;
        assert!(check_setup(&s).is_ok(), "{count}");
    }
    for count in [0u32, 3, 5, 9] {
        let mut s = setup();
        s.gpus[0].count = count;
        assert!(check_setup(&s).is_err(), "{count}");
    }

    let mut s = setup();
    s.gpus[0].id = String::new();
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.gpus[0].id = "g".repeat(81);
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.gpus[0].id = "bad\tid".into();
    assert!(check_setup(&s).is_err());
}

#[test]
fn setup_checks_args_and_gpu_args() {
    let mut s = setup();
    s.args = strings(&["--trust-remote-code"]);
    let err = check_setup(&s).unwrap_err();
    assert!(err.contains("would run code from the model's page"));

    let mut s = setup();
    s.gpus[0].args = strings(&["--port", "8000"]);
    let err = check_setup(&s).unwrap_err();
    assert!(err.contains("--port"));

    let mut s = setup();
    s.args = strings(&["--max-num-seqs", "8"]);
    s.gpus[0].args = strings(&["--enforce-eager"]);
    assert!(check_setup(&s).is_ok());
}

#[test]
fn setup_rejects_bad_volume_and_times() {
    let mut s = setup();
    s.volume_gb = 9;
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.volume_gb = 4001;
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.max_minutes = 14;
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.max_minutes = 1441;
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.quiet_minutes = 4;
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.quiet_minutes = 121;
    assert!(check_setup(&s).is_err());

    let mut s = setup();
    s.max_minutes = 20;
    s.quiet_minutes = 30;
    assert!(check_setup(&s).is_err());
}

#[test]
fn setup_rejects_bad_limits() {
    for limit in [4.004, 0.49, 500.01, -1.0, f64::NAN, f64::INFINITY] {
        let mut s = setup();
        s.limit_usd = limit;
        assert!(check_setup(&s).is_err(), "{limit}");
    }
}

#[test]
fn old_quotes_default_to_text_only() {
    let mut saved = serde_json::to_value(run_with_phase(Phase::Ready).quote).unwrap();
    saved.as_object_mut().unwrap().remove("images");
    let quote: Quote = serde_json::from_value(saved).unwrap();
    assert!(!quote.images);
}

#[test]
fn endpoint_images_follow_only_the_settings_used_for_this_gpu() {
    use crate::runpod::pod::accepts_images;

    let mut quote = run_with_phase(Phase::Ready).quote;
    assert!(!accepts_images(&quote));
    quote.images = true;
    quote.setup.gpus.push(gpu_choice("gpu-2", 1));
    quote.setup.gpus[1].args = strings(&["--language-model-only"]);
    assert!(accepts_images(&quote));
    quote.gpu_index = 1;
    assert!(!accepts_images(&quote));
    quote.setup.gpus[1].args = strings(&[r#"--limit-mm-per-prompt={"image":0}"#]);
    assert!(!accepts_images(&quote));
    quote.setup.gpus[1].args.clear();
    for (limit, enabled) in [
        (r#"{"video":0,"image":2}"#, true),
        (r#"{"image": 0}"#, false),
        (r#"{"image":{"count":0}}"#, false),
        ("image=0,video=1", false),
    ] {
        quote.setup.args = strings(&["--limit-mm-per-prompt", limit]);
        assert_eq!(accepts_images(&quote), enabled, "{limit}");
    }
}

#[test]
fn args_accept_every_allowed_flag() {
    let no_value = strings(&[
        "--enable-auto-tool-choice",
        "--enable-prefix-caching",
        "--enable-expert-parallel",
        "--disable-custom-all-reduce",
        "--enforce-eager",
        "--async-scheduling",
        "--language-model-only",
    ]);
    assert!(check_args(&no_value).is_ok());

    let cases: [(&str, &str); 21] = [
        ("--limit-mm-per-prompt", r#"{"image":0}"#),
        ("--tensor-parallel-size", "2"),
        ("--pipeline-parallel-size", "1"),
        ("--data-parallel-size", "1"),
        ("--kv-cache-dtype", "fp8"),
        ("--gpu-memory-utilization", "0.9"),
        ("--max-num-seqs", "16"),
        ("--max-num-batched-tokens", "4096"),
        ("--block-size", "16"),
        ("--dtype", "bfloat16"),
        ("--quantization", "compressed-tensors"),
        ("--tokenizer-mode", "auto"),
        ("--tool-call-parser", "hermes"),
        ("--reasoning-parser", "deepseek_r1"),
        ("--moe-backend", "auto"),
        ("--attention-backend", "flashinfer"),
        ("--attention_config.indexer_kv_dtype", "fp8_e4m3"),
        ("--speculative-config", "{}"),
        ("--compilation-config", "{}"),
        ("--reasoning-config", "{}"),
        ("--max-cudagraph-capture-size", "512"),
    ];
    for (flag, value) in cases {
        assert!(check_args(&strings(&[flag, value])).is_ok(), "{flag}");
        let joined = format!("{flag}={value}");
        assert!(check_args(&[joined]).is_ok(), "{flag}");
    }
}

#[test]
fn args_accept_hyphen_or_underscore_spelling() {
    assert!(check_args(&strings(&["--max_num_seqs", "4"])).is_ok());
    assert!(check_args(&strings(&["--tensor_parallel_size=2"])).is_ok());
    assert!(check_args(&strings(&["--gpu_memory_utilization", "0.9"])).is_ok());
}

#[test]
fn args_reject_duplicates_and_refused_flags() {
    let err = check_args(&strings(&["--max-num-seqs", "2", "--max_num_seqs", "8"])).unwrap_err();
    assert!(err.contains("more than once"));

    let err = check_args(&strings(&["--enforce-eager", "--enforce_eager"])).unwrap_err();
    assert!(err.contains("more than once"));

    let err = check_args(&strings(&["--port", "8000"])).unwrap_err();
    assert!(err.contains("--port"));

    for args in [
        strings(&["--trust-remote-code"]),
        strings(&["--trust-remote-code=1"]),
        strings(&["--trust_remote_code"]),
    ] {
        let err = check_args(&args).unwrap_err();
        assert!(err.contains("would run code from the model's page"));
    }
}

#[test]
fn args_reject_stray_and_malformed_items() {
    for args in [
        strings(&["8000"]),
        strings(&["--dtype", "fp16", "stray"]),
        strings(&["--dtype"]),
        strings(&["--dtype", "--quantization"]),
        strings(&["--dtype="]),
        strings(&["--dtype=--fp16"]),
        strings(&["--enforce-eager=1"]),
        strings(&["--enforce-eager", "extra"]),
        strings(&["--dtype", "fp\n16"]),
        strings(&["--dtype\t", "fp16"]),
        strings(&[""]),
        strings(&["--"]),
    ] {
        assert!(check_args(&args).is_err(), "{args:?}");
    }
}

#[test]
fn args_enforce_count_and_length_limits() {
    let many = vec!["--enforce-eager".to_string(); 41];
    let err = check_args(&many).unwrap_err();
    assert!(err.contains("at most 40"));

    let value = "a".repeat(392);
    let item = format!("--dtype={value}");
    assert_eq!(item.len(), 400);
    assert!(check_args(&[item]).is_ok());

    let value = "a".repeat(393);
    let item = format!("--dtype={value}");
    assert_eq!(item.len(), 401);
    let err = check_args(&[item]).unwrap_err();
    assert!(err.contains("400"));
}

#[test]
fn args_check_gpu_memory_range() {
    for value in ["0.5", "0.98", "0.75"] {
        assert!(check_args(&strings(&["--gpu-memory-utilization", value])).is_ok());
    }
    for value in ["0.49", "0.981", "NaN", "inf", "abc", ""] {
        assert!(
            check_args(&strings(&["--gpu-memory-utilization", value])).is_err(),
            "{value}"
        );
    }
}

#[test]
fn args_check_config_json_and_keys() {
    assert!(check_args(&strings(&[
        "--compilation-config",
        "{\"level\": 2, \"sizes\": [1, 2, 3]}"
    ]))
    .is_ok());
    assert!(check_args(&strings(&[
        "--reasoning-config",
        "{\"nested\": [{\"ok\": true}]}"
    ]))
    .is_ok());

    for bad in ["[]", "\"x\"", "{\"level\":", "null"] {
        assert!(check_args(&strings(&["--speculative-config", bad])).is_err());
    }

    for key in ["model", "model_path", "Path", "URL", "code_id", "cache_dir"] {
        let payload = format!("{{\"outer\": {{\"{key}\": 1}}}}");
        let err = check_args(&strings(&["--compilation-config", &payload])).unwrap_err();
        assert!(err.contains(key), "{key}");
    }

    let nested = "{\"items\": [{\"deep\": {\"some_model\": \"x\"}}]}";
    assert!(check_args(&strings(&["--speculative-config", nested])).is_err());
}

#[test]
fn gpu_args_product_must_match_count() {
    assert!(gpu_matches_args(1, &[], &[]).is_ok());
    assert!(gpu_matches_args(2, &[], &[]).is_err());

    let tensor2 = strings(&["--tensor-parallel-size", "2"]);
    assert!(gpu_matches_args(2, &tensor2, &[]).is_ok());
    assert!(gpu_matches_args(4, &tensor2, &[]).is_err());

    let pipeline2 = strings(&["--pipeline-parallel-size=2"]);
    let data2 = strings(&["--data_parallel_size", "2"]);
    let both = strings(&[
        "--tensor-parallel-size",
        "2",
        "--pipeline-parallel-size",
        "2",
    ]);
    assert!(gpu_matches_args(8, &both, &data2).is_ok());
    assert!(gpu_matches_args(4, &tensor2, &pipeline2).is_ok());

    assert!(gpu_matches_args(1, &strings(&["--tensor-parallel-size", "0"]), &[]).is_err());
    assert!(gpu_matches_args(2, &strings(&["--tensor-parallel-size"]), &[]).is_err());
    assert!(gpu_matches_args(2, &strings(&["--tensor-parallel-size", "two"]), &[]).is_err());
    assert!(gpu_matches_args(2, &tensor2, &tensor2).is_err());

    let huge = u128::MAX.to_string();
    let huge_args = strings(&["--tensor-parallel-size", &huge]);
    assert!(gpu_matches_args(2, &huge_args, &huge_args).is_err());
}

#[test]
fn spent_counts_open_ended_and_skips_clocks_going_back() {
    let ended = pod("p1", Some("id1"), PodKind::Gpu, 0, Some(3600), 2.0);
    assert_eq!(spent(&[ended], 9999), 2.0);

    let open = pod("p2", None, PodKind::Download, 100, None, 1.0);
    assert_eq!(spent(&[open], 3700), 1.0);

    let back_now = pod("p3", None, PodKind::Gpu, 100, None, 1.0);
    assert_eq!(spent(&[back_now], 50), 0.0);

    let back_end = pod("p4", Some("id4"), PodKind::Gpu, 100, Some(50), 1.0);
    assert_eq!(spent(&[back_end], 1000), 0.0);

    let negative = pod("p5", Some("id5"), PodKind::Gpu, 0, Some(3600), -2.0);
    assert_eq!(spent(&[negative], 3600), 0.0);

    let zero = pod("p6", Some("id6"), PodKind::Gpu, 0, Some(3600), 0.0);
    assert_eq!(spent(&[zero], 3600), 0.0);

    let second = pod("p7", Some("id7"), PodKind::Gpu, 0, Some(1), 3600.0);
    assert_eq!(spent(&[second], 2), 1.0);
}

#[test]
fn spent_adds_pods_and_handles_huge_times() {
    let pods = [
        pod("a", Some("a"), PodKind::Gpu, 0, Some(3600), 1.0),
        pod("b", Some("b"), PodKind::Download, 0, Some(1800), 1.0),
    ];
    assert_eq!(spent(&pods, 99999), 1.5);

    let huge = pod("h", Some("h"), PodKind::Gpu, i64::MIN, Some(i64::MAX), 1.0);
    let total = spent(&[huge], 0);
    assert!(total.is_finite());
    assert!(total > 0.0);
}

#[test]
fn limit_time_needs_a_running_pod_with_positive_rate() {
    let now = 10_000;
    assert_eq!(limit_time(&[], 5.0, now), None);

    let ended = pod("p", Some("id"), PodKind::Gpu, 0, Some(now), 1.0);
    assert_eq!(limit_time(&[ended], 5.0, now), None);

    let zero = pod("z", None, PodKind::Gpu, now, None, 0.0);
    assert_eq!(limit_time(&[zero], 5.0, now), None);

    let negative = pod("n", None, PodKind::Gpu, now, None, -1.0);
    assert_eq!(limit_time(&[negative], 5.0, now), None);
}

#[test]
fn limit_time_accounts_for_spent_and_slack() {
    let now = 10_000;
    let running = pod("p", None, PodKind::Gpu, now, None, 1.0);
    assert_eq!(
        limit_time(&[running], 1.0, now),
        Some(now + 3600 - SLACK_SECONDS)
    );

    let half_spent = pod("p", None, PodKind::Gpu, now - 1800, None, 1.0);
    assert_eq!(
        limit_time(&[half_spent], 1.0, now),
        Some(now + 1800 - SLACK_SECONDS)
    );

    let over = pod("p", None, PodKind::Gpu, now - 7200, None, 1.0);
    assert_eq!(
        limit_time(&[over], 1.0, now),
        Some(now - 3600 - SLACK_SECONDS)
    );
}

#[test]
fn limit_time_ignores_ended_rates_but_keeps_their_spend() {
    let now = 10_000;
    let ended = pod(
        "old",
        Some("old"),
        PodKind::Download,
        now - 1800,
        Some(now),
        1.0,
    );
    let running = pod("new", None, PodKind::Gpu, now, None, 1.0);
    assert_eq!(
        limit_time(&[ended, running], 1.0, now),
        Some(now + 1800 - SLACK_SECONDS)
    );
}

#[test]
fn hard_end_picks_the_smaller() {
    assert_eq!(hard_end(100, None), 100);
    assert_eq!(hard_end(100, Some(50)), 50);
    assert_eq!(hard_end(100, Some(150)), 100);
    assert_eq!(hard_end(100, Some(100)), 100);
}

#[test]
fn lease_uses_fifteen_minutes_while_loading() {
    let now = 1000;
    for phase in [
        Phase::Downloading,
        Phase::WaitingGpu,
        Phase::Starting,
        Phase::Loading,
    ] {
        assert_eq!(lease(phase, 0, 5, 100_000, now), now + 15 * 60);
        assert_eq!(lease(phase, 0, 30, 100_000, now), now + 30 * 60);
    }
}

#[test]
fn lease_uses_last_active_when_ready() {
    let now = 10_000;
    assert_eq!(lease(Phase::Ready, now - 300, 10, 100_000, now), now + 300);
    assert_eq!(lease(Phase::Ready, now - 1000, 10, 100_000, now), now + 5);
}

#[test]
fn lease_respects_hard_end_and_floor() {
    let now = 1000;
    assert_eq!(lease(Phase::Loading, 0, 15, now + 100, now), now + 100);
    assert_eq!(lease(Phase::Loading, 0, 15, now + 20, now), now + 20);
    assert_eq!(lease(Phase::Loading, 0, 15, now - 100, now), now + 5);
    assert_eq!(lease(Phase::Ready, 0, 5, now - 100, now), now + 5);

    let huge_now = i64::MAX - 30;
    assert_eq!(lease(Phase::Loading, 0, 15, i64::MAX, huge_now), i64::MAX);
    assert_eq!(lease(Phase::Ready, i64::MAX, 120, i64::MAX, 0), i64::MAX);
}

#[test]
fn should_move_has_asymmetric_dead_bands() {
    assert!(should_move(None, 100));
    assert!(!should_move(Some(100), 100));
    assert!(!should_move(Some(100), 96));
    assert!(should_move(Some(100), 95));
    assert!(!should_move(Some(100), 219));
    assert!(should_move(Some(100), 220));
    assert!(should_move(Some(i64::MAX), i64::MIN));
    assert!(should_move(Some(i64::MIN), i64::MAX));
}

#[test]
fn stop_now_orders_limit_time_and_quiet() {
    let now = 10_000;
    assert_eq!(
        stop_now(Phase::Ready, now, 10, now - 1, Some(now), now),
        Some(StopReason::Limit)
    );
    assert_eq!(
        stop_now(Phase::Ready, now, 10, now, Some(now + 1), now),
        Some(StopReason::Time)
    );
    assert_eq!(
        stop_now(Phase::Ready, now - 600, 10, now + 1000, None, now),
        Some(StopReason::Quiet)
    );
    assert_eq!(
        stop_now(Phase::Ready, now - 599, 10, now + 1000, None, now),
        None
    );
    assert_eq!(
        stop_now(Phase::Loading, now - 600, 10, now + 1000, None, now),
        None
    );
    assert_eq!(
        stop_now(Phase::Downloading, now, 10, now, None, now),
        Some(StopReason::Time)
    );
    assert_eq!(
        stop_now(Phase::Downloading, now, 10, now + 1, Some(now), now),
        Some(StopReason::Limit)
    );
}

#[test]
fn stop_now_skips_over_nostock_and_queued() {
    let now = 10_000;
    for phase in [Phase::Stopped, Phase::Failed] {
        assert_eq!(stop_now(phase, 0, 10, now - 10, Some(now - 10), now), None);
    }
    assert_eq!(
        stop_now(Phase::NoStock, 0, 10, now + 10, Some(now - 10), now),
        None
    );
    assert_eq!(
        stop_now(Phase::NoStock, 0, 10, now, Some(now - 10), now),
        Some(StopReason::Time)
    );
    assert_eq!(
        stop_now(Phase::Queued, 0, 10, now + 10, Some(now - 10), now),
        None
    );
    assert_eq!(
        stop_now(Phase::Queued, 0, 10, now - 1, Some(now - 1), now),
        Some(StopReason::Time)
    );
    assert_eq!(
        stop_now(Phase::Ready, i64::MAX, 120, i64::MAX, None, 0),
        None
    );
}

#[test]
fn pick_place_with_a_volume_returns_that_place_only() {
    let places = vec![place(
        "dc1",
        false,
        1.0,
        vec![ps("gpu-a", Stock::None)],
        vec![ps("cpu1", Stock::High)],
    )];
    let cpus = vec![cpu_offer("cpu1", 0.1, 50.0)];
    let gpus = vec![gpu_choice("gpu-a", 1)];
    assert_eq!(
        pick_place(&places, &cpus, &gpus, 0, Some("dc1")),
        Ok("dc1".to_string())
    );

    let places = vec![place(
        "dc1",
        true,
        1.0,
        vec![ps("gpu-b", Stock::High)],
        vec![ps("cpu1", Stock::High)],
    )];
    let err = pick_place(&places, &cpus, &gpus, 0, Some("dc1")).unwrap_err();
    assert!(err.contains("volume"));
    assert!(pick_place(&places, &cpus, &gpus, 0, Some("dc9")).is_err());
    assert!(pick_place(&places, &cpus, &gpus, 5, Some("dc1")).is_err());
}

#[test]
fn pick_place_ranks_stock_other_gpus_price_and_id() {
    let cpus = vec![cpu_offer("cpu1", 0.1, 50.0)];
    let gpus = vec![gpu_choice("gpu-a", 2), gpu_choice("gpu-b", 2)];

    let places = vec![
        place(
            "dc_low",
            true,
            0.1,
            vec![ps("gpu-a", Stock::Low)],
            vec![ps("cpu1", Stock::High)],
        ),
        place(
            "dc_high",
            true,
            9.9,
            vec![ps("gpu-a", Stock::High)],
            vec![ps("cpu1", Stock::High)],
        ),
    ];
    assert_eq!(
        pick_place(&places, &cpus, &gpus, 0, None),
        Ok("dc_high".to_string())
    );

    let places = vec![
        place(
            "dc_one",
            true,
            0.1,
            vec![ps("gpu-a", Stock::High)],
            vec![ps("cpu1", Stock::High)],
        ),
        place(
            "dc_two",
            true,
            0.2,
            vec![ps("gpu-a", Stock::High), ps("gpu-b", Stock::Low)],
            vec![ps("cpu1", Stock::High)],
        ),
    ];
    assert_eq!(
        pick_place(&places, &cpus, &gpus, 0, None),
        Ok("dc_two".to_string())
    );

    let places = vec![
        place(
            "dc_cheap",
            true,
            1.0,
            vec![ps("gpu-a", Stock::High)],
            vec![ps("cpu1", Stock::High)],
        ),
        place(
            "dc_dear",
            true,
            2.0,
            vec![ps("gpu-a", Stock::High)],
            vec![ps("cpu1", Stock::High)],
        ),
    ];
    assert_eq!(
        pick_place(&places, &cpus, &gpus, 0, None),
        Ok("dc_cheap".to_string())
    );

    let places = vec![
        place(
            "dc_b",
            true,
            1.0,
            vec![ps("gpu-a", Stock::High)],
            vec![ps("cpu1", Stock::High)],
        ),
        place(
            "dc_a",
            true,
            1.0,
            vec![ps("gpu-a", Stock::High)],
            vec![ps("cpu1", Stock::High)],
        ),
    ];
    assert_eq!(
        pick_place(&places, &cpus, &gpus, 0, None),
        Ok("dc_a".to_string())
    );
}

#[test]
fn pick_place_skips_unusable_places() {
    let cpus = vec![cpu_offer("cpu1", 0.1, 2.0)];
    let gpus = vec![gpu_choice("gpu-a", 1)];
    let places = vec![
        place(
            "no_volumes",
            false,
            1.0,
            vec![ps("gpu-a", Stock::High)],
            vec![ps("cpu1", Stock::High)],
        ),
        place(
            "wrong_gpu",
            true,
            1.0,
            vec![ps("gpu-b", Stock::High)],
            vec![ps("cpu1", Stock::High)],
        ),
        place(
            "no_cpu_stock",
            true,
            1.0,
            vec![ps("gpu-a", Stock::High)],
            vec![ps("cpu1", Stock::None)],
        ),
    ];
    assert!(pick_place(&places, &cpus, &gpus, 0, None).is_err());

    let places = vec![place(
        "no_such_cpu",
        true,
        1.0,
        vec![ps("gpu-a", Stock::High)],
        vec![ps("cpu9", Stock::High)],
    )];
    assert!(pick_place(&places, &cpus, &gpus, 0, None).is_err());

    let good_cpus = vec![cpu_offer("cpu1", 0.1, 50.0)];
    let places = vec![place(
        "low_stock",
        true,
        1.0,
        vec![ps("gpu-a", Stock::None)],
        vec![ps("cpu1", Stock::High)],
    )];
    assert_eq!(
        pick_place(&places, &good_cpus, &gpus, 0, None),
        Ok("low_stock".to_string())
    );
}

#[test]
fn pick_cpu_chooses_cheapest_usable_with_stock() {
    let spot = place(
        "dc1",
        true,
        1.0,
        Vec::new(),
        vec![
            ps("cpu1", Stock::High),
            ps("cpu2", Stock::High),
            ps("cpu3", Stock::None),
            ps("cpu4", Stock::High),
        ],
    );
    let cpus = vec![
        cpu_offer("cpu1", 0.5, 50.0),
        cpu_offer("cpu2", 0.2, 50.0),
        cpu_offer("cpu3", 0.01, 50.0),
        cpu_offer("cpu4", 0.05, 2.0),
        cpu_offer("cpu5", 0.01, 50.0),
    ];
    assert_eq!(
        pick_cpu(&spot, &cpus).map(|cpu| cpu.id),
        Some("cpu2".to_string())
    );

    let spot = place("dc2", true, 1.0, Vec::new(), vec![ps("cpu6", Stock::Low)]);
    let cpus = vec![cpu_offer("cpu6", 0.3, 2.5)];
    assert_eq!(
        pick_cpu(&spot, &cpus).map(|cpu| cpu.id),
        Some("cpu6".to_string())
    );
}

#[test]
fn pick_cpu_breaks_ties_and_handles_empty() {
    let spot = place(
        "dc1",
        true,
        1.0,
        Vec::new(),
        vec![ps("cpu_b", Stock::High), ps("cpu_a", Stock::High)],
    );
    let cpus = vec![cpu_offer("cpu_b", 0.2, 50.0), cpu_offer("cpu_a", 0.2, 50.0)];
    assert_eq!(
        pick_cpu(&spot, &cpus).map(|cpu| cpu.id),
        Some("cpu_a".to_string())
    );

    let empty = place("empty", true, 1.0, Vec::new(), Vec::new());
    assert!(pick_cpu(&empty, &cpus).is_none());
    assert!(pick_cpu(&empty, &[]).is_none());
}

#[test]
fn ready_minutes_covers_download_and_load() {
    assert_eq!(ready_minutes(0, false), (5, 5));
    assert_eq!(ready_minutes(0, true), (5, 5));
    assert_eq!(ready_minutes(150_000_000, false), (6, 6));
    assert_eq!(ready_minutes(150_000_000, true), (6, 6));

    assert_eq!(ready_minutes(600_000_000_000, false), (15, 55));
    assert_eq!(ready_minutes(600_000_000_000, true), (40, 122));
    assert_eq!(ready_minutes(600_000_000_000, false), (15, 55));
}

#[test]
fn ready_minutes_handles_huge_models() {
    let (low, high) = ready_minutes(u64::MAX, true);
    assert!(low > 0);
    assert!(high >= low);
}

#[test]
fn estimate_adds_full_gpu_time_and_download() {
    assert_eq!(estimate(0.0, 0.0, 0.0, false, 0, 60), 0.0);
    assert_eq!(estimate(1.0, 0.0, 0.0, false, 0, 60), 1.0);
    assert_eq!(estimate(1.0, 1.0, 0.0, false, 0, 30), 1.0);
    assert_eq!(estimate(1.0, 0.0, 0.0, false, 0, 1), 0.02);
    assert_eq!(estimate(0.1, 0.2, 0.0, false, 0, 60), 0.3);
    assert_eq!(estimate(1.0, 0.0, 3.6, true, 15_000_000_000, 60), 1.1);
    assert_eq!(estimate(1.0, 0.0, 3.6, false, 15_000_000_000, 60), 1.0);
    assert_eq!(estimate(0.0, 0.0, 3.6, true, 15_000_000_000, 60), 0.1);
}

#[test]
fn limit_minutes_takes_slack_and_caps() {
    assert_eq!(limit_minutes(1.0, 1.0, 0.0, 0.0, 120), 57);
    assert_eq!(limit_minutes(1.0, 0.5, 0.5, 0.0, 120), 57);
    assert_eq!(limit_minutes(1.0, 1.0, 0.0, 0.5, 120), 27);
    assert_eq!(limit_minutes(0.61, 1.0, 0.0, 0.0, 120), 33);
    assert_eq!(limit_minutes(500.0, 0.01, 0.0, 0.0, 120), 120);
    assert_eq!(limit_minutes(0.5, 1.0, 0.0, 0.5, 120), 0);
    assert_eq!(limit_minutes(0.4, 1.0, 0.0, 0.5, 120), 0);
    assert_eq!(limit_minutes(10.0, 1.0, 0.0, 0.0, 0), 0);
}

#[test]
fn limit_minutes_handles_zero_rates_and_infinities() {
    assert_eq!(limit_minutes(10.0, 0.0, 0.0, 0.0, 120), 120);
    assert_eq!(limit_minutes(0.0, 0.0, 0.0, 0.0, 120), 0);
    assert_eq!(limit_minutes(10.0, -1.0, 0.0, 0.0, 120), 0);
    assert_eq!(limit_minutes(f64::INFINITY, 1.0, 0.0, 0.0, 120), 120);
    assert_eq!(limit_minutes(f64::MAX, 1.0, 0.0, 0.0, 60), 60);
    assert_eq!(limit_minutes(10.0, f64::INFINITY, 0.0, 0.0, 120), 0);
    assert_eq!(limit_minutes(f64::NAN, 1.0, 0.0, 0.0, 120), 0);
    assert_eq!(limit_minutes(10.0, f64::NAN, 0.0, 0.0, 120), 0);
}

#[test]
fn load_progress_uses_the_last_complete_bar_or_the_warmup_message() {
    let mark = "Loading safetensors checkpoint shards:";
    let log = format!("worker: {mark}  1% Completed|#|\r{mark}  68% Completed\r{mark} 75%");
    assert_eq!(parse_load(&log), Some((0.68, false)));
    assert_eq!(
        parse_load(&format!("{mark} 100% Completed")),
        Some((1.0, false))
    );
    assert_eq!(
        parse_load(&format!("{log}\nLoading weights took 13 GiB")),
        Some((1.0, true))
    );
    for bad in ["garbage", "99% Completed", "", "Loading weights"] {
        assert_eq!(parse_load(bad), None);
    }
    for bad in ["101", "-1", "x", "4x", "0.5"] {
        assert_eq!(parse_load(&format!("{mark} {bad}% Completed")), None);
    }
}

#[test]
fn parse_metrics_sums_labels_and_reads_both_names() {
    let text = r#"
# HELP vllm:num_requests_running Number of requests running
vllm:num_requests_running{model_name="a b {x} \"quoted\""} 2
vllm:num_requests_running{model_name="other"} 1.5
vllm:num_requests_waiting{model_name="m"} 3
vllm:num_requests_waiting_by_reason{reason="capacity"} 99
vllm:generation_tokens_total{model_name="m"} 10
vllm:prompt_tokens_total{model_name="m"} 20
vllm:kv_cache_usage_perc{model_name="m"} 0.4
vllm:gpu_cache_usage_perc{model_name="m"} 0.7
"#;
    let m = parse_metrics(text);
    assert_eq!(m.running, 3.5);
    assert_eq!(m.waiting, 3.0);
    assert_eq!(m.generated, 10.0);
    assert_eq!(m.prompted, 20.0);
    assert_eq!(m.cache, Some(0.7));
    assert!(m.known);
}

#[test]
fn parse_metrics_uses_one_of_name_and_total() {
    let m = parse_metrics(
        "vllm:num_requests_running 1\nvllm:generation_tokens 7\nvllm:generation_tokens_total 5\n",
    );
    assert_eq!(m.generated, 7.0);
    assert!(m.known);

    let m = parse_metrics(
        "vllm:num_requests_running 1\nvllm:generation_tokens_total{model_name=\"a\"} 5\nvllm:generation_tokens_total{model_name=\"b\"} 6\n",
    );
    assert_eq!(m.generated, 11.0);
    assert!(m.known);
}

#[test]
fn parse_metrics_ignores_nan_inf_and_unknowns() {
    let m = parse_metrics(
        "vllm:num_requests_running NaN\nvllm:num_requests_waiting inf\nvllm:generation_tokens_total -inf\nvllm:prompt_tokens NaN\nvllm:kv_cache_usage_perc NaN\n",
    );
    assert_eq!(m, Metrics::default());
    assert!(!m.known);
    assert_eq!(m.cache, None);
}

#[test]
fn parse_metrics_known_needs_running_and_generated() {
    let m = parse_metrics("vllm:num_requests_running 2\n");
    assert_eq!(m.running, 2.0);
    assert_eq!(m.generated, 0.0);
    assert!(!m.known);

    let m = parse_metrics("vllm:generation_tokens_total 4\n");
    assert_eq!(m.generated, 4.0);
    assert_eq!(m.running, 0.0);
    assert!(!m.known);
}

#[test]
fn parse_metrics_cache_is_max_and_allows_timestamps() {
    let m = parse_metrics(
        "vllm:num_requests_running 1 1700000000\nvllm:generation_tokens_total 1.5e2 1700000000\nvllm:generation_tokens_created 999\nvllm:kv_cache_usage_perc{model_name=\"a\"} 0.2\nvllm:kv_cache_usage_perc{model_name=\"b\"} 0.5\n",
    );
    assert_eq!(m.running, 1.0);
    assert_eq!(m.generated, 150.0);
    assert_eq!(m.cache, Some(0.5));
    assert!(m.known);
}

#[test]
fn parse_metrics_skips_malformed_lines() {
    let m = parse_metrics(
        "vllm:num_requests_running{model_name=\"unclosed 5\n\nnot a metric\nvllm:num_requests_waiting{model_name=\"a\"} \n",
    );
    assert_eq!(m, Metrics::default());
}

#[test]
fn is_use_detects_work_and_ignores_unknowns() {
    assert!(is_use(None, &metrics(1.0, 0.0, 0.0, 0.0)));
    assert!(is_use(None, &metrics(0.0, 1.0, 0.0, 0.0)));

    let unknown = Metrics {
        running: 1.0,
        ..Default::default()
    };
    assert!(!is_use(None, &unknown));
    assert!(!is_use(None, &metrics(0.0, 0.0, 10.0, 0.0)));

    let before = metrics(0.0, 0.0, 10.0, 10.0);
    assert!(is_use(Some(&before), &metrics(0.0, 0.0, 11.0, 10.0)));
    assert!(is_use(Some(&before), &metrics(0.0, 0.0, 10.0, 11.0)));
    assert!(!is_use(Some(&before), &before));
    assert!(!is_use(Some(&before), &metrics(0.0, 0.0, 9.0, 10.0)));
    assert!(!is_use(Some(&before), &metrics(0.0, 0.0, 9.0, 11.0)));
    assert!(!is_use(Some(&before), &metrics(0.0, 0.0, 11.0, 9.0)));
    assert!(is_use(Some(&before), &metrics(1.0, 0.0, 1.0, 1.0)));

    let unknown_before = Metrics {
        generated: 0.0,
        known: false,
        ..Default::default()
    };
    assert!(!is_use(Some(&unknown_before), &metrics(0.0, 0.0, 5.0, 0.0)));
}

#[test]
fn speed_divides_generated_and_handles_resets() {
    let before = metrics(0.0, 0.0, 100.0, 0.0);
    let after = metrics(0.0, 0.0, 200.0, 0.0);
    assert_eq!(speed(&before, &after, 10.0), 10.0);
    assert_eq!(speed(&before, &after, 2.5), 40.0);
    assert_eq!(speed(&before, &metrics(0.0, 0.0, 50.0, 0.0), 10.0), 0.0);
    assert_eq!(speed(&before, &before, 10.0), 0.0);
    assert_eq!(speed(&before, &after, 0.0), 0.0);
    assert_eq!(speed(&before, &after, -5.0), 0.0);
    assert_eq!(speed(&before, &after, -2.5), 0.0);
    assert_eq!(speed(&before, &after, f64::NAN), 0.0);
}

#[test]
fn pod_names_use_one_prefix_and_kind() {
    assert_eq!(
        pod_name("ab12cd34", "run1", PodKind::Gpu, 1),
        "clupiler-ab12cd34-run1-gpu-1"
    );
    assert_eq!(
        pod_name("clupiler-ab12cd34", "run1", PodKind::Download, 3),
        "clupiler-ab12cd34-run1-download-3"
    );
}

#[test]
fn is_ours_matches_id_or_none_id_name_only() {
    let runs = vec![run_with_pods(
        Phase::Ready,
        vec![pod(
            "clupiler-inst-r1-gpu-1",
            Some("id-1"),
            PodKind::Gpu,
            0,
            None,
            1.0,
        )],
    )];
    assert!(is_ours("id-1", "anything", &runs));
    assert!(!is_ours("id-2", "clupiler-inst-r1-gpu-1", &runs));

    let none_runs = vec![run_with_pods(
        Phase::Ready,
        vec![pod(
            "clupiler-inst-r2-gpu-1",
            None,
            PodKind::Gpu,
            0,
            None,
            1.0,
        )],
    )];
    assert!(is_ours("any-id", "clupiler-inst-r2-gpu-1", &none_runs));
    assert!(!is_ours("any-id", "clupiler-inst-r2-gpu-2", &none_runs));

    assert!(!is_ours("any-id", "clupiler-inst-r3-gpu-1", &[]));
    let other_runs = vec![run_with_pods(
        Phase::Stopped,
        vec![pod(
            "clupiler-inst-r4-gpu-1",
            Some("id-4"),
            PodKind::Gpu,
            0,
            Some(100),
            1.0,
        )],
    )];
    assert!(!is_ours("id-x", "clupiler-inst-r4-gpu-1", &other_runs));
}

#[test]
fn apply_extend_adds_time_and_raises_limit() {
    let run = run_with_phase(Phase::Ready);
    let now = 1000;
    assert_eq!(apply_extend(&run, 30, 20.0, now), Ok((3600 + 1800, 20.0)));
    assert!(apply_extend(&run, 30, 20.004, now).is_err());
    assert_eq!(apply_extend(&run, 30, 10.0, now), Ok((3600 + 1800, 10.0)));
    assert_eq!(apply_extend(&run, 30, 500.0, now), Ok((3600 + 1800, 500.0)));
    assert_eq!(apply_extend(&run, 0, 10.0, now), Ok((3600, 10.0)));
}

#[test]
fn apply_extend_refuses_after_the_end_and_bad_limits() {
    for phase in [
        Phase::Stopped,
        Phase::Failed,
        Phase::Stopping,
        Phase::NoStock,
        Phase::Queued,
    ] {
        let run = run_with_phase(phase);
        assert!(apply_extend(&run, 30, 20.0, 1000).is_err());
    }
    let run = run_with_phase(Phase::Ready);
    assert!(apply_extend(&run, 30, 9.99, 1000).is_err());
    assert!(apply_extend(&run, 30, 500.01, 1000).is_err());
    assert!(apply_extend(&run, 30, f64::NAN, 1000).is_err());
    assert!(apply_extend(&run, 30, f64::INFINITY, 1000).is_err());
    assert!(apply_extend(&run, 30, -1.0, 1000).is_err());
}

#[test]
fn apply_extend_caps_at_twenty_four_hours_from_now() {
    let mut run = run_with_phase(Phase::Ready);
    run.end_by = 0;
    let now = 0;
    assert_eq!(apply_extend(&run, 1440, 10.0, now), Ok((86_400, 10.0)));
    assert!(apply_extend(&run, 1441, 10.0, now).is_err());
    assert!(apply_extend(&run, u32::MAX, 10.0, now).is_err());

    let mut run = run_with_phase(Phase::Ready);
    run.end_by = i64::MAX;
    let now = i64::MAX;
    assert_eq!(apply_extend(&run, 1, 10.0, now), Ok((i64::MAX, 10.0)));
}

#[test]
fn start_only_goes_on_at_the_prices_on_the_card() {
    let mut quote = run_with_phase(Phase::Storage).quote;
    quote.setup.volume_gb = 10;
    let same = || Prices {
        gpu_hour: Some(1.0),
        disk_hour: 0.1,
        download: Some(("cpu".into(), 0.2)),
        volume_gb_month: 0.1,
    };
    assert_eq!(still_the_price(&quote, &same()), Ok(()));
    let cheaper = Prices {
        gpu_hour: Some(0.5),
        ..same()
    };
    assert_eq!(still_the_price(&quote, &cheaper), Ok(()));
    let rises = [
        (
            Prices {
                gpu_hour: Some(1.001),
                ..same()
            },
            "The GPU",
        ),
        (
            Prices {
                gpu_hour: Some(1.2),
                ..same()
            },
            "The GPU",
        ),
        (
            Prices {
                disk_hour: 0.3,
                ..same()
            },
            "The disk",
        ),
        (
            Prices {
                download: Some(("cpu".into(), 0.4)),
                ..same()
            },
            "The download machine",
        ),
        (
            Prices {
                volume_gb_month: 0.2,
                ..same()
            },
            "The storage",
        ),
    ];
    for (now, what) in rises {
        assert!(still_the_price(&quote, &now).unwrap_err().starts_with(what));
    }
    let gone = Prices {
        gpu_hour: None,
        ..same()
    };
    assert!(still_the_price(&quote, &gone).is_err());
    let no_machine = Prices {
        download: None,
        ..same()
    };
    assert!(still_the_price(&quote, &no_machine).is_err());
    // With the model already on paid storage neither of those two matters.
    quote.needs_download = false;
    quote.volume_id = Some("vol".into());
    let dearer_storage = Prices {
        download: None,
        volume_gb_month: 9.0,
        ..same()
    };
    assert_eq!(still_the_price(&quote, &dearer_storage), Ok(()));
}

#[test]
fn temporary_runs_only_check_gpu_and_disk_prices() {
    let mut quote = run_with_phase(Phase::Storage).quote;
    quote.setup.temporary = true;
    quote.data_center.clear();
    quote.download_hour = 0.0;
    quote.storage_month = 0.0;
    let mut now = Prices {
        gpu_hour: Some(quote.gpu_hour),
        disk_hour: quote.disk_hour,
        download: None,
        volume_gb_month: 9.0,
    };
    assert_eq!(still_the_price(&quote, &now), Ok(()));
    now.download = Some(("cpu".into(), 2.0));
    assert_eq!(still_the_price(&quote, &now), Ok(()));
    now.disk_hour += 0.1;
    assert!(still_the_price(&quote, &now)
        .unwrap_err()
        .starts_with("The disk"));
    now.disk_hour = quote.disk_hour;
    now.gpu_hour = Some(quote.gpu_hour + 0.1);
    assert!(still_the_price(&quote, &now)
        .unwrap_err()
        .starts_with("The GPU"));
}

#[test]
fn dearer_ignores_rounding_and_refuses_nonsense() {
    assert!(!dearer(3.5, 3.504));
    assert!(dearer(3.5, 3.51));
    assert!(dearer(3.5, f64::NAN));
}

#[test]
fn seconds_left_counts_what_is_spent_and_the_slack() {
    let used = [pod("one", Some("a"), PodKind::Gpu, 0, Some(3600), 4.0)];
    assert_eq!(seconds_left(&used, 10.0, 6.0, 3600), 3600 - 180);
    assert!(seconds_left(&used, 4.0, 6.0, 3600) <= 0);
    assert_eq!(seconds_left(&used, 10.0, 0.0, 3600), 0);
    assert_eq!(seconds_left(&used, 10.0, f64::NAN, 3600), 0);
}

#[test]
fn off_why_names_the_end_that_comes_first() {
    assert_eq!(off_why(100, 500, Some(900)), StopReason::Quiet);
    assert_eq!(off_why(500, 500, Some(900)), StopReason::Time);
    assert_eq!(off_why(400, 500, Some(400)), StopReason::Limit);
    assert_eq!(off_why(500, 500, None), StopReason::Time);
}

#[test]
fn shared_and_gpu_settings_must_work_together() {
    let mut setup = Setup {
        args: strings(&["--dtype", "auto"]),
        gpus: vec![GpuChoice {
            id: "A".into(),
            count: 2,
            args: strings(&["--tensor-parallel-size", "2"]),
        }],
        ..setup()
    };
    assert_eq!(check_choice(&setup, 0).unwrap().id, "A");
    assert!(check_choices(&setup).is_ok());
    assert!(check_choices(&crate::runpod::first_setup()).is_ok());
    setup.gpus.push(gpu_choice("B", 4));
    assert!(check_choices(&setup).unwrap_err().starts_with("For 4x B:"));
    assert!(check_choice(&setup, 1).is_err());
    setup.gpus[0].args = vec![];
    assert!(check_choice(&setup, 0).is_err());
    setup.gpus[0].args = strings(&["--tensor-parallel-size", "2", "--dtype=bfloat16"]);
    assert!(check_choice(&setup, 0)
        .unwrap_err()
        .contains("more than once"));
}
