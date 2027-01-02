//! Pure rules for Runpod costs, leases, safety checks and monitoring.
//! Nothing here does I/O or reads the clock: every time is passed in.
use std::cmp::Ordering;
use std::collections::HashSet;

use serde_json::Value;

use crate::runpod::types::{
    Budget, BudgetView, CpuOffer, GpuChoice, Kind, Phase, Place, PodKind, PodRecord, Quote, Run,
    Setup, Stock, StopReason,
};

/// Runpod can be up to 90 seconds late stopping a pod, so limits fire three minutes early.
pub const SLACK_SECONDS: i64 = 180;
/// Runpod may take this long to act on a stop time, so ours is that much earlier.
pub const STOP_DELAY: i64 = 90;
const SECONDS_PER_MINUTE: i64 = 60;
const SECONDS_PER_HOUR: i64 = 3600;
const SECONDS_PER_DAY: i64 = 24 * SECONDS_PER_HOUR;
const BYTES_PER_MB: f64 = 1_000_000.0;
const MAX_ARGS: usize = 40;
const MAX_ARG_CHARS: usize = 400;
const REFUSED_CONFIG_KEY_PARTS: [&str; 5] = ["model", "path", "url", "code", "dir"];

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Metrics {
    /// Newest ComfyUI prompt in history, including work done in the browser.
    pub newest: Option<String>,
    pub running: f64,
    pub waiting: f64,
    pub generated: f64,
    pub prompted: f64,
    pub cache: Option<f64>,
    pub known: bool,
}

pub fn check_chat(chat: Option<&str>) -> Result<(), String> {
    if chat.is_some_and(|id| !(1..=200).contains(&id.chars().count())) {
        return Err("The chat id must be 1 to 200 characters.".into());
    }
    Ok(())
}

pub fn check_setup(setup: &Setup) -> Result<(), String> {
    let name_len = setup.name.chars().count();
    if name_len == 0 || name_len > 60 {
        return Err("Give the setup a name of 1 to 60 characters.".into());
    }
    if has_control(&setup.name) {
        return Err("The setup name can't contain tabs or line breaks.".into());
    }
    match setup.kind {
        Kind::Text => {
            check_model(&setup.model, &setup.revision)?;
            if !(2048..=1_048_576).contains(&setup.context_tokens) {
                return Err(
                    "The context length must be between 2,048 and 1,048,576 tokens.".into(),
                );
            }
        }
        Kind::Image => {
            super::pictures::model(setup)?;
            if setup.context_tokens != 0 || !setup.args.is_empty() {
                return Err(
                    "Picture setups need zero context tokens and no extra settings.".into(),
                );
            }
        }
    }
    if setup.gpus.is_empty() || setup.gpus.len() > 4 {
        return Err("Choose between 1 and 4 GPU choices.".into());
    }
    for gpu in &setup.gpus {
        if !matches!(gpu.count, 1 | 2 | 4 | 8) {
            return Err("A GPU choice can ask for 1, 2, 4 or 8 GPUs.".into());
        }
        let id_len = gpu.id.chars().count();
        if id_len == 0 || id_len > 80 {
            return Err("Each GPU id must be 1 to 80 characters.".into());
        }
        if has_control(&gpu.id) {
            return Err("GPU ids can't contain tabs or line breaks.".into());
        }
        if setup.kind == Kind::Text {
            check_args(&gpu.args).map_err(|reason| format!("For GPU {}: {reason}", gpu.id))?;
        } else if gpu.count != 1 || !gpu.args.is_empty() {
            return Err("Each picture choice needs one GPU and no extra settings.".into());
        }
    }
    if setup.kind == Kind::Text {
        check_args(&setup.args)?;
    }
    if !(10..=4000).contains(&setup.volume_gb) {
        return Err("The network volume must be between 10 and 4,000 GB.".into());
    }
    if !(15..=1440).contains(&setup.max_minutes) {
        return Err("The longest time on must be between 15 and 1,440 minutes.".into());
    }
    if !(5..=120).contains(&setup.quiet_minutes) {
        return Err("The quiet time must be between 5 and 120 minutes.".into());
    }
    if setup.quiet_minutes > setup.max_minutes {
        return Err("The quiet time can't be longer than the longest time on.".into());
    }
    if (setup.limit_usd * 100.0).round() / 100.0 != setup.limit_usd {
        return Err(WHOLE_CENTS.into());
    }
    if !setup.limit_usd.is_finite() || !(0.50..=500.0).contains(&setup.limit_usd) {
        return Err("The spending limit must be between $0.50 and $500.".into());
    }
    Ok(())
}

fn has_control(text: &str) -> bool {
    text.chars().any(char::is_control)
}

pub fn check_model(model: &str, revision: &str) -> Result<(), String> {
    if model.contains("..") {
        return Err("The model name can't contain two dots in a row.".into());
    }
    if !valid_repo(model) {
        return Err(
            "Write the model as owner/name using only letters, numbers, dots, dashes and underscores."
                .into(),
        );
    }
    if !valid_revision(revision) {
        return Err("The model revision must be 40 lowercase hex characters.".into());
    }
    Ok(())
}

fn valid_repo(model: &str) -> bool {
    let Some((owner, name)) = model.split_once('/') else {
        return false;
    };
    if owner.is_empty() || name.is_empty() || name.contains('/') || model.contains("..") {
        return false;
    }
    model
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'))
}

fn valid_revision(revision: &str) -> bool {
    revision.is_empty()
        || (revision.len() == 40
            && revision
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

pub fn check_args(args: &[String]) -> Result<(), String> {
    if args.len() > MAX_ARGS {
        return Err(format!("Use at most {MAX_ARGS} extra settings."));
    }
    for item in args {
        if item.chars().count() > MAX_ARG_CHARS {
            return Err(format!(
                "Each extra setting can be at most {MAX_ARG_CHARS} characters."
            ));
        }
        if has_control(item) {
            return Err("Extra settings can't contain tabs or line breaks.".into());
        }
    }
    let mut seen = HashSet::new();
    let mut i = 0;
    while i < args.len() {
        let item = args[i].as_str();
        if !item.starts_with("--") || item == "--" {
            return Err(format!(
                "\"{item}\" is not a vLLM setting: settings must start with --."
            ));
        }
        let (raw_flag, attached) = match item.split_once('=') {
            Some((flag, value)) => (flag, Some(value)),
            None => (item, None),
        };
        let canonical = canonical_flag(raw_flag);
        if canonical == "--trust-remote-code" {
            return Err("--trust-remote-code would run code from the model's page.".into());
        }
        let takes_value = is_one_value_flag(&canonical);
        if !takes_value && !is_no_value_flag(&canonical) {
            return Err(format!("{raw_flag} is not an allowed vLLM setting."));
        }
        if !seen.insert(canonical.clone()) {
            return Err(format!("{raw_flag} was given more than once."));
        }
        if !takes_value {
            if attached.is_some() {
                return Err(format!("{raw_flag} doesn't take a value."));
            }
            i += 1;
            continue;
        }
        let value = if let Some(value) = attached {
            value
        } else {
            i += 1;
            if i >= args.len() || args[i].starts_with("--") {
                return Err(format!("{raw_flag} needs a value."));
            }
            args[i].as_str()
        };
        check_arg_value(raw_flag, &canonical, value)?;
        i += 1;
    }
    Ok(())
}

fn canonical_flag(flag: &str) -> String {
    flag.replace('_', "-")
}

fn is_no_value_flag(flag: &str) -> bool {
    matches!(
        flag,
        "--enable-auto-tool-choice"
            | "--enable-prefix-caching"
            | "--enable-expert-parallel"
            | "--disable-custom-all-reduce"
            | "--enforce-eager"
            | "--async-scheduling"
            | "--language-model-only"
    )
}

fn is_one_value_flag(flag: &str) -> bool {
    matches!(
        flag,
        "--tensor-parallel-size"
            | "--pipeline-parallel-size"
            | "--data-parallel-size"
            | "--kv-cache-dtype"
            | "--gpu-memory-utilization"
            | "--max-num-seqs"
            | "--max-num-batched-tokens"
            | "--block-size"
            | "--dtype"
            | "--quantization"
            | "--tokenizer-mode"
            | "--tool-call-parser"
            | "--reasoning-parser"
            | "--moe-backend"
            | "--attention-backend"
            | "--attention-config.indexer-kv-dtype"
            | "--speculative-config"
            | "--compilation-config"
            | "--reasoning-config"
            | "--max-cudagraph-capture-size"
            | "--limit-mm-per-prompt"
    )
}

fn is_config_flag(flag: &str) -> bool {
    matches!(
        flag,
        "--speculative-config" | "--compilation-config" | "--reasoning-config"
    )
}

fn check_arg_value(raw_flag: &str, canonical: &str, value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err(format!("{raw_flag} needs a value."));
    }
    if value.starts_with("--") {
        return Err(format!("{raw_flag} needs a value, not another setting."));
    }
    if canonical == "--gpu-memory-utilization" {
        let number = value
            .parse::<f64>()
            .map_err(|_| format!("{raw_flag} needs a number between 0.5 and 0.98."))?;
        if !number.is_finite() || !(0.5..=0.98).contains(&number) {
            return Err(format!("{raw_flag} needs a number between 0.5 and 0.98."));
        }
    }
    if is_config_flag(canonical) {
        check_config_json(raw_flag, value)?;
    }
    Ok(())
}

fn check_config_json(raw_flag: &str, text: &str) -> Result<(), String> {
    let value: Value =
        serde_json::from_str(text).map_err(|_| format!("{raw_flag} must be a JSON object."))?;
    if !value.is_object() {
        return Err(format!("{raw_flag} must be a JSON object."));
    }
    if let Some(bad) = bad_config_key(&value) {
        return Err(format!(
            "{raw_flag} can't use the key \"{bad}\": it could point to a file, a web address or code."
        ));
    }
    Ok(())
}

fn bad_config_key(value: &Value) -> Option<String> {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                let lower = key.to_ascii_lowercase();
                if REFUSED_CONFIG_KEY_PARTS
                    .iter()
                    .any(|part| lower.contains(part))
                {
                    return Some(key.clone());
                }
                if let Some(bad) = bad_config_key(child) {
                    return Some(bad);
                }
            }
            None
        }
        Value::Array(items) => {
            for child in items {
                if let Some(bad) = bad_config_key(child) {
                    return Some(bad);
                }
            }
            None
        }
        _ => None,
    }
}

/// Whether the shared settings and this GPU's own ones work together.
pub fn check_choice(setup: &Setup, index: usize) -> Result<&GpuChoice, String> {
    let choice = setup
        .gpus
        .get(index)
        .ok_or("That GPU is not in the setup")?;
    if setup.kind == Kind::Image {
        return Ok(choice);
    }
    gpu_matches_args(choice.count, &setup.args, &choice.args)?;
    // vLLM quietly takes the last of two, so a repeat would hide what the card promised.
    check_args(&[&setup.args[..], &choice.args[..]].concat())?;
    Ok(choice)
}

#[cfg(test)]
pub fn check_choices(setup: &Setup) -> Result<(), String> {
    for (index, gpu) in setup.gpus.iter().enumerate() {
        check_choice(setup, index)
            .map_err(|reason| format!("For {}x {}: {reason}", gpu.count, gpu.id))?;
    }
    Ok(())
}

pub fn gpu_matches_args(count: u32, args: &[String], gpu_args: &[String]) -> Result<(), String> {
    let mut tensor: Option<u128> = None;
    let mut pipeline: Option<u128> = None;
    let mut data: Option<u128> = None;
    for list in [args, gpu_args] {
        let mut i = 0;
        while i < list.len() {
            let item = list[i].as_str();
            let (flag, attached) = match item.split_once('=') {
                Some((flag, value)) => (flag, Some(value)),
                None => (item, None),
            };
            let canonical = canonical_flag(flag);
            let slot = match canonical.as_str() {
                "--tensor-parallel-size" => Some(&mut tensor),
                "--pipeline-parallel-size" => Some(&mut pipeline),
                "--data-parallel-size" => Some(&mut data),
                _ => None,
            };
            if let Some(slot) = slot {
                if slot.is_some() {
                    return Err(format!("{flag} was given more than once."));
                }
                let value = if let Some(value) = attached {
                    value
                } else {
                    i += 1;
                    if i >= list.len() || list[i].starts_with("--") {
                        return Err(format!("{flag} needs a whole number."));
                    }
                    list[i].as_str()
                };
                let number = value
                    .parse::<u128>()
                    .map_err(|_| format!("{flag} needs a whole number."))?;
                *slot = Some(number);
            }
            i += 1;
        }
    }
    let product = tensor
        .unwrap_or(1)
        .saturating_mul(pipeline.unwrap_or(1))
        .saturating_mul(data.unwrap_or(1));
    if product == u128::from(count) {
        Ok(())
    } else {
        Err(format!(
            "This GPU choice has {count} GPU(s), but the parallel settings add up to {product}."
        ))
    }
}

// Keep the decimal values from the store until the total is rounded. Rounding
// each pod first, even to billionths, charges an extra cent for three thirds.
const UNITS_PER_USD: u128 = 10u128.pow(18);
const UNITS_PER_CENT: u128 = UNITS_PER_USD / 100;
// A button that says $4.00 must not stand for $4.004.
const WHOLE_CENTS: &str = "The spending limit must be in whole cents.";
const BAD_AMOUNT: &str = "The Runpod spending amounts are invalid. Check the budget and run.";

fn units(usd: f64) -> Result<u128, String> {
    if !usd.is_finite() || usd < 0.0 {
        return Err(BAD_AMOUNT.into());
    }
    if usd == 0.0 {
        return Ok(0);
    }
    // The shortest decimal that round-trips, without the noise of multiplying
    // a binary float by a power of ten. Any smaller remainder counts against us.
    let text = usd.to_string();
    let (whole, fraction) = text.split_once('.').unwrap_or((&text, ""));
    let (digits, tail) = fraction.split_at(fraction.len().min(18));
    let value = format!("{whole}{digits:0<18}")
        .parse::<u128>()
        .map_err(|_| BAD_AMOUNT)?;
    value
        .checked_add(u128::from(!tail.is_empty()))
        .ok_or_else(|| BAD_AMOUNT.into())
}

fn dollars(value: u128) -> Result<f64, String> {
    let whole = value / UNITS_PER_USD;
    let fraction = value % UNITS_PER_USD;
    let usd = format!("{whole}.{fraction:018}")
        .parse::<f64>()
        .map_err(|_| BAD_AMOUNT)?;
    // Settling a run must never release money just because the store uses f64.
    Ok(if units(usd)? < value {
        usd.next_up()
    } else {
        usd
    })
}

pub fn check_budget(amount: f64) -> Result<(), String> {
    if !(1.0..=500.0).contains(&amount) || (amount * 100.0).round() / 100.0 != amount {
        return Err("Set a budget from $1 to $500 in whole cents.".into());
    }
    Ok(())
}

pub fn check_run_amounts(run: &Run) -> Result<(), String> {
    if !(0.0..=500.0).contains(&run.limit_usd)
        || !(0.0..=run.limit_usd).contains(&run.agent_usd)
        || !run.spent_usd.is_finite()
        || run.spent_usd < 0.0
    {
        return Err(BAD_AMOUNT.into());
    }
    Ok(())
}

/// The extra dollars needed now, and the whole reservation after the raise.
pub fn agent_raise(run: &Run, limit: f64) -> Result<(f64, f64), String> {
    let raise = units(limit)?
        .checked_sub(units(run.limit_usd)?)
        .ok_or(BAD_AMOUNT)?;
    let granted = units(run.agent_usd)?.checked_add(raise).ok_or(BAD_AMOUNT)?;
    Ok((dollars(raise)?, dollars(granted)?))
}

fn budget_total<'a>(
    budget: &Budget,
    runs: impl IntoIterator<Item = &'a Run>,
) -> Result<u128, String> {
    check_budget(budget.amount_usd)?;
    let mut total = units(budget.settled_usd)?;
    for run in runs {
        if run.budget_id.as_ref() != Some(&budget.id) {
            continue;
        }
        check_run_amounts(run)?;
        let granted = units(run.agent_usd)?;
        // Until Runpod confirms the stop the whole reservation counts. Afterwards
        // spend the clicked part first, including any overshoot in the agent's share.
        let cost = if run.phase.over() {
            let clicked = units(run.limit_usd)?
                .checked_sub(granted)
                .ok_or(BAD_AMOUNT)?;
            units(run.spent_usd)?.saturating_sub(clicked)
        } else {
            granted
        };
        total = total.checked_add(cost).ok_or(BAD_AMOUNT)?;
    }
    Ok(total)
}

pub fn settle(budget: &Budget, run: &Run) -> Result<f64, String> {
    dollars(budget_total(budget, [run])?)
}

/// As with the agent budget, round once, after adding any fractional overruns.
pub fn reserved_cents(amounts: impl IntoIterator<Item = f64>) -> u128 {
    let mut total = 0u128;
    for amount in amounts {
        total = total.saturating_add(units(amount).unwrap_or(u128::MAX));
    }
    total.div_ceil(UNITS_PER_CENT)
}

pub fn budget_view<'a>(
    budget: &Budget,
    runs: impl IntoIterator<Item = &'a Run>,
) -> Result<BudgetView, String> {
    let used = budget_total(budget, runs)?.div_ceil(UNITS_PER_CENT);
    let amount = (budget.amount_usd * 100.0).round() as u128;
    Ok(BudgetView {
        amount_usd: budget.amount_usd,
        used_usd: used as f64 / 100.0,
        left_usd: amount.saturating_sub(used) as f64 / 100.0,
        set_at: budget.set_at,
    })
}

pub fn spent(pods: &[PodRecord], now: i64) -> f64 {
    let mut total = 0.0;
    for pod in pods {
        // Asked for, never came, given up on. Until then it counts, as it may be on.
        if pod.id.is_none() && pod.ended_at.is_some() {
            continue;
        }
        total += cost(pod, pod.ended_at.unwrap_or(now));
    }
    total
}

/// What one pod cost up to `end`.
pub fn cost(pod: &PodRecord, end: i64) -> f64 {
    let from = pod.rate_from.unwrap_or(pod.asked_at);
    let elapsed = end.saturating_sub(from).max(0);
    if elapsed == 0 || pod.rate.is_nan() || pod.rate <= 0.0 {
        return pod.paid;
    }
    pod.paid + pod.rate * elapsed as f64 / SECONDS_PER_HOUR as f64
}

pub fn limit_time(pods: &[PodRecord], limit_usd: f64, now: i64) -> Option<i64> {
    let mut rate = 0.0;
    for pod in pods {
        if pod.ended_at.is_none() && pod.rate > 0.0 {
            rate += pod.rate;
        }
    }
    if rate.is_nan() || rate <= 0.0 {
        return None;
    }
    let remaining = limit_usd - spent(pods, now);
    let seconds = (remaining / rate * SECONDS_PER_HOUR as f64).ceil();
    let at = now
        .saturating_add(seconds as i64)
        .saturating_sub(SLACK_SECONDS);
    Some(at)
}

/// What Runpod asks now, in dollars per hour for a whole pod.
#[derive(Clone, Debug, PartialEq)]
pub struct Prices {
    /// None: Runpod no longer sells this GPU.
    pub gpu_hour: Option<f64>,
    pub disk_hour: f64,
    /// The cheapest small machine for the download there now, and its price.
    pub download: Option<(String, f64)>,
    pub volume_gb_month: f64,
}

/// More than the card said. Half a cent is rounding.
pub fn dearer(said: f64, now: f64) -> bool {
    !said.is_finite() || said < 0.0 || !now.is_finite() || now < 0.0 || now > said + 0.005
}

/// Start only goes on at the prices the user saw.
pub fn still_the_price(quote: &Quote, now: &Prices) -> Result<(), String> {
    let gpu = now
        .gpu_hour
        .ok_or("Runpod no longer sells that GPU. Make a new card.")?;
    let cpu = quote.needs_download && !quote.setup.temporary;
    let download = match &now.download {
        Some((_, hour)) => *hour,
        None if cpu => return Err("Runpod has no small machine for the download there now".into()),
        None => 0.0,
    };
    let size = f64::from(quote.setup.volume_gb);
    let went_up = [
        ("The GPU", quote.gpu_hour, gpu, "an hour", true),
        ("The disk", quote.disk_hour, now.disk_hour, "an hour", true),
        (
            "The download machine",
            quote.download_hour,
            download,
            "an hour",
            cpu,
        ),
        (
            "The storage",
            quote.storage_month,
            now.volume_gb_month * size,
            "a month",
            !quote.setup.temporary && quote.volume_id.is_none(),
        ),
    ]
    .into_iter()
    // Allow one last bit of multiplication noise ($0.07 * 100), not a price increase.
    .find(|(_, said, now, _, counts)| {
        *counts
            && (!said.is_finite()
                || *said < 0.0
                || !now.is_finite()
                || *now < 0.0
                || *now > said.next_up())
    });
    match went_up {
        Some((what, _, now, per, _)) => Err(format!(
            "{what} went up to ${now:.2} {per}. Refresh the card to see the new total."
        )),
        None => Ok(()),
    }
}

/// Seconds a new pod at `rate` can run before the limit, with the usual slack.
pub fn seconds_left(pods: &[PodRecord], limit_usd: f64, rate: f64, now: i64) -> i64 {
    if rate.is_nan() || rate <= 0.0 {
        return 0;
    }
    let left = (limit_usd - spent(pods, now)) / rate * SECONDS_PER_HOUR as f64;
    (left as i64).saturating_sub(SLACK_SECONDS)
}

/// Which of the three ends comes first once the model is ready.
pub fn off_why(stop_at: i64, end_by: i64, limit_time: Option<i64>) -> StopReason {
    if limit_time.is_some_and(|at| at <= end_by && at <= stop_at) {
        StopReason::Limit
    } else if end_by <= stop_at {
        StopReason::Time
    } else {
        StopReason::Quiet
    }
}

pub fn hard_end(end_by: i64, limit_time: Option<i64>) -> i64 {
    match limit_time {
        Some(limit_at) => end_by.min(limit_at),
        None => end_by,
    }
}

pub fn lease(phase: Phase, last_active: i64, quiet_minutes: u32, hard_end: i64, now: i64) -> i64 {
    let quiet_seconds = i64::from(quiet_minutes).saturating_mul(SECONDS_PER_MINUTE);
    let wanted = match phase {
        Phase::Ready => last_active.saturating_add(quiet_seconds),
        _ => {
            now.saturating_add(i64::from(quiet_minutes.max(15)).saturating_mul(SECONDS_PER_MINUTE))
        }
    };
    // Runpod only takes a time in the future. Past the end, the caller turns it off at once.
    wanted.min(hard_end).max(now.saturating_add(5))
}

pub fn should_move(current: Option<i64>, wanted: i64) -> bool {
    match current {
        None => true,
        Some(current) => {
            current.saturating_sub(wanted) >= 5 || wanted.saturating_sub(current) >= 120
        }
    }
}

pub fn stop_now(
    phase: Phase,
    last_active: i64,
    quiet_minutes: u32,
    end_by: i64,
    limit_time: Option<i64>,
    now: i64,
) -> Option<StopReason> {
    if phase.over() {
        return None;
    }
    if matches!(phase, Phase::NoStock | Phase::Queued) {
        if end_by <= now {
            return Some(StopReason::Time);
        }
        return None;
    }
    if let Some(limit_at) = limit_time {
        if limit_at <= now {
            return Some(StopReason::Limit);
        }
    }
    if end_by <= now {
        return Some(StopReason::Time);
    }
    if phase == Phase::Ready {
        let quiet_seconds = i64::from(quiet_minutes).saturating_mul(SECONDS_PER_MINUTE);
        if last_active.saturating_add(quiet_seconds) <= now {
            return Some(StopReason::Quiet);
        }
    }
    None
}

pub fn pick_place(
    places: &[Place],
    cpus: &[CpuOffer],
    gpus: &[GpuChoice],
    gpu_index: usize,
    have_volume_in: Option<&str>,
) -> Result<String, String> {
    let wanted = gpus
        .get(gpu_index)
        .ok_or_else(|| "This setup has no GPU choice at that position.".to_string())?;
    if let Some(place_id) = have_volume_in {
        let place = places
            .iter()
            .find(|place| place.id == place_id)
            .ok_or_else(|| "Couldn't find the place that has your volume.".to_string())?;
        if !place.gpus.iter().any(|gpu| gpu.id == wanted.id) {
            return Err(format!(
                "The place \"{}\" that has your volume doesn't offer the {} GPU.",
                place.name, wanted.id
            ));
        }
        return Ok(place.id.clone());
    }
    let mut best: Option<(&Place, Stock, usize)> = None;
    for place in places {
        if !place.volumes || !place.gpus.iter().any(|gpu| gpu.id == wanted.id) {
            continue;
        }
        if pick_cpu(place, cpus).is_none() {
            continue;
        }
        let stock = place
            .gpus
            .iter()
            .filter(|gpu| gpu.id == wanted.id)
            .map(|gpu| gpu.stock)
            .max()
            .unwrap_or(Stock::None);
        let others = gpus
            .iter()
            .enumerate()
            .filter(|(index, choice)| {
                *index != gpu_index && place.gpus.iter().any(|gpu| gpu.id == choice.id)
            })
            .count();
        let better = match &best {
            None => true,
            Some((best_place, best_stock, best_others)) => {
                if stock != *best_stock {
                    stock > *best_stock
                } else if others != *best_others {
                    others > *best_others
                } else {
                    match place.volume_gb_month.total_cmp(&best_place.volume_gb_month) {
                        Ordering::Less => true,
                        Ordering::Greater => false,
                        Ordering::Equal => place.id < best_place.id,
                    }
                }
            }
        };
        if better {
            best = Some((place, stock, others));
        }
    }
    best.map(|(place, _, _)| place.id.clone())
        .ok_or_else(|| "No place can hold this setup right now.".to_string())
}

pub fn pick_cpu(place: &Place, cpus: &[CpuOffer]) -> Option<CpuOffer> {
    let mut best: Option<&CpuOffer> = None;
    for cpu in cpus {
        let has_stock = place
            .cpus
            .iter()
            .any(|stock| stock.id == cpu.id && stock.stock != Stock::None);
        if !has_stock || cpu.max_disk_gb_per_vcpu * 4.0 < 10.0 {
            continue;
        }
        let better = match best {
            None => true,
            Some(best_cpu) => match cpu.price_vcpu_hour.total_cmp(&best_cpu.price_vcpu_hour) {
                Ordering::Less => true,
                Ordering::Greater => false,
                Ordering::Equal => cpu.id < best_cpu.id,
            },
        };
        if better {
            best = Some(cpu);
        }
    }
    best.cloned()
}

pub fn ready_minutes(model_bytes: u64, needs_download: bool) -> (u32, u32) {
    let model_mb = model_bytes as f64 / BYTES_PER_MB;
    let download_low = if needs_download {
        model_mb / 400.0
    } else {
        0.0
    };
    let download_high = if needs_download {
        model_mb / 150.0
    } else {
        0.0
    };
    let load_base = 5.0 * SECONDS_PER_MINUTE as f64;
    let load_low = load_base + model_mb / 1000.0;
    let load_high = load_base + model_mb / 200.0;
    (
        ceil_minutes(download_low + load_low),
        ceil_minutes(download_high + load_high),
    )
}

fn ceil_minutes(seconds: f64) -> u32 {
    if seconds.is_nan() || seconds <= 0.0 {
        return 0;
    }
    let minutes = (seconds / SECONDS_PER_MINUTE as f64).ceil();
    if !minutes.is_finite() || minutes >= u32::MAX as f64 {
        return u32::MAX;
    }
    minutes as u32
}

pub fn estimate(
    gpu_hour: f64,
    disk_hour: f64,
    download_hour: f64,
    needs_download: bool,
    model_bytes: u64,
    max_minutes: u32,
) -> f64 {
    let gpu_cost = (gpu_hour + disk_hour) * (f64::from(max_minutes) / SECONDS_PER_MINUTE as f64);
    let download_cost = if needs_download {
        let seconds = model_bytes as f64 / (150.0 * BYTES_PER_MB);
        download_hour * seconds / SECONDS_PER_HOUR as f64
    } else {
        0.0
    };
    round_up_cent(gpu_cost + download_cost)
}

fn round_up_cent(usd: f64) -> f64 {
    if usd.is_nan() || usd <= 0.0 {
        return 0.0;
    }
    if !usd.is_finite() {
        return usd;
    }
    let cents = usd * 100.0;
    if !cents.is_finite() {
        return usd;
    }
    ((cents - 1e-9).ceil() / 100.0).max(0.0)
}

pub fn limit_minutes(
    limit: f64,
    gpu_hour: f64,
    disk_hour: f64,
    download_cost: f64,
    max_minutes: u32,
) -> u32 {
    if limit.is_nan() {
        return 0;
    }
    let available = limit - download_cost;
    if available.is_nan() || available <= 0.0 {
        return 0;
    }
    let rate = gpu_hour + disk_hour;
    if rate.is_nan() {
        return 0;
    }
    if rate < 0.0 {
        return 0;
    }
    if rate == 0.0 {
        return max_minutes;
    }
    let seconds = available / rate * SECONDS_PER_HOUR as f64 - SLACK_SECONDS as f64;
    if seconds.is_nan() || seconds <= 0.0 {
        return 0;
    }
    let minutes = (seconds / SECONDS_PER_MINUTE as f64).floor();
    if !minutes.is_finite() || minutes >= f64::from(max_minutes) {
        return max_minutes;
    }
    minutes as u32
}

/// Fraction of the weights loaded, and whether warmup has begun.
pub fn parse_load(log: &str) -> Option<(f64, bool)> {
    if log.contains("Loading weights took") {
        return Some((1.0, true));
    }
    let bar = "Loading safetensors checkpoint shards:";
    log.rsplit(['\r', '\n']).find_map(|line| {
        let (_, rest) = line.rsplit_once(bar)?;
        let (number, _) = rest.trim_start().split_once("% Completed")?;
        let percent = number.parse::<u8>().ok()?;
        (percent <= 100).then_some((f64::from(percent) / 100.0, false))
    })
}

pub fn parse_metrics(text: &str) -> Metrics {
    let mut sums = [[0.0f64; 2]; 4];
    let mut seen = [[false; 2]; 4];
    let mut cache: Option<f64> = None;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'{' {
            i += 1;
        }
        let name = &line[..i];
        if name.is_empty() {
            continue;
        }
        if i < bytes.len() && bytes[i] == b'{' {
            i += 1;
            let mut in_quotes = false;
            let mut escaped = false;
            let mut closed = false;
            while i < bytes.len() {
                let byte = bytes[i];
                if in_quotes {
                    if escaped {
                        escaped = false;
                    } else if byte == b'\\' {
                        escaped = true;
                    } else if byte == b'"' {
                        in_quotes = false;
                    }
                } else if byte == b'"' {
                    in_quotes = true;
                } else if byte == b'}' {
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                continue;
            }
        }
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            continue;
        }
        let rest = &line[i..];
        let token = rest.split_whitespace().next().unwrap_or("");
        let Ok(value) = token.parse::<f64>() else {
            continue;
        };
        if !value.is_finite() {
            continue;
        }
        let (base, is_total) = match name.strip_suffix("_total") {
            Some(base) => (base, true),
            None => (name, false),
        };
        let index = usize::from(is_total);
        let field = match base {
            "vllm:num_requests_running" => Some(0usize),
            "vllm:num_requests_waiting" => Some(1usize),
            "vllm:generation_tokens" => Some(2usize),
            "vllm:prompt_tokens" => Some(3usize),
            "vllm:kv_cache_usage_perc" | "vllm:gpu_cache_usage_perc" => None,
            _ => continue,
        };
        if let Some(field) = field {
            sums[field][index] += value;
            seen[field][index] = true;
        } else {
            cache = Some(match cache {
                Some(old) => old.max(value),
                None => value,
            });
        }
    }
    let pick = |field: usize| -> (f64, bool) {
        if seen[field][0] {
            (sums[field][0], true)
        } else if seen[field][1] {
            (sums[field][1], true)
        } else {
            (0.0, false)
        }
    };
    let (running, running_known) = pick(0);
    let (waiting, _) = pick(1);
    let (generated, generated_known) = pick(2);
    let (prompted, _) = pick(3);
    Metrics {
        newest: None,
        running,
        waiting,
        generated,
        prompted,
        cache,
        known: running_known && generated_known,
    }
}

pub fn is_use(before: Option<&Metrics>, after: &Metrics) -> bool {
    if !after.known {
        return false;
    }
    if after.running > 0.0 || after.waiting > 0.0 {
        return true;
    }
    let Some(before) = before else {
        return false;
    };
    if !before.known {
        return false;
    }
    if after.newest.is_some() && after.newest != before.newest {
        return true;
    }
    if after.generated < before.generated || after.prompted < before.prompted {
        return false;
    }
    after.generated > before.generated || after.prompted > before.prompted
}

pub fn speed(before: &Metrics, after: &Metrics, seconds: f64) -> f64 {
    if !seconds.is_finite() || seconds <= 0.0 {
        return 0.0;
    }
    if after.generated < before.generated {
        return 0.0;
    }
    let difference = after.generated - before.generated;
    if difference.is_nan() || difference <= 0.0 {
        return 0.0;
    }
    difference / seconds
}

pub fn pod_name(install: &str, run: &str, kind: PodKind, attempt: u32) -> String {
    let prefix = if install.starts_with("clupiler-") {
        install.to_string()
    } else {
        format!("clupiler-{install}")
    };
    let kind = match kind {
        PodKind::Download => "download",
        PodKind::Gpu => "gpu",
    };
    format!("{prefix}-{run}-{kind}-{attempt}")
}

pub fn is_ours(pod_id: &str, pod_name: &str, runs: &[Run]) -> bool {
    runs.iter().any(|run| {
        run.pods.iter().any(|pod| match &pod.id {
            Some(id) => id == pod_id,
            None => pod.name == pod_name,
        })
    })
}

pub fn apply_extend(
    run: &Run,
    add_minutes: u32,
    limit_usd: f64,
    now: i64,
) -> Result<(i64, f64), String> {
    if run.phase.over() {
        return Err("This run is already over.".into());
    }
    if run.phase == Phase::Stopping || run.stop_wanted.is_some() {
        return Err("It is turning off".into());
    }
    // The time is counted anew once there is a GPU, so more of it would be lost.
    if matches!(run.phase, Phase::NoStock | Phase::Queued) {
        return Err("It has no GPU yet. Add time once it has one.".into());
    }
    check_run_amounts(run)?;
    if !limit_usd.is_finite() {
        return Err("The spending limit must be a number.".into());
    }
    if limit_usd != run.limit_usd && (limit_usd * 100.0).round() / 100.0 != limit_usd {
        return Err(WHOLE_CENTS.into());
    }
    if limit_usd < run.limit_usd {
        return Err("The spending limit can only go up.".into());
    }
    if limit_usd > 500.0 {
        return Err("The spending limit can be at most $500.".into());
    }
    let end_by = run
        .end_by
        .saturating_add(i64::from(add_minutes).saturating_mul(SECONDS_PER_MINUTE));
    let latest = now.saturating_add(SECONDS_PER_DAY);
    if end_by > latest {
        return Err("A run can last at most 24 hours from now.".into());
    }
    Ok((end_by, limit_usd))
}

#[cfg(test)]
#[path = "rules_tests.rs"]
mod rules_tests;
