//! What survives a crash: `runpod/runpod.json`, and the secrets in the Keychain.
use super::link::private_dir;
use super::rules;
use super::types::{Ask, Budget, BudgetView, Quote, Run, Setup, Together};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const PAST_RUNS: usize = 20;
pub const MAX_RUNS: usize = 4;

/// A network volume Clupiler made. Only these can be deleted from the page.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OwnVolume {
    /// None from just before the create call until Runpod answers.
    pub id: Option<String>,
    pub name: String,
    pub size_gb: u32,
    pub data_center: String,
    pub gb_month: f64,
    #[serde(default)]
    pub models: Vec<String>,
    /// The model it was made for, which may be there only in part.
    #[serde(default)]
    pub made_for: String,
    /// The Runpod account it is on.
    #[serde(default)]
    pub account: String,
    /// When Runpod was last asked to make it.
    #[serde(default)]
    pub asked_at: i64,
}

/// A request without an answer that was given up on, and may still bring a pod.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Loose {
    pub name: String,
    pub run: String,
    #[serde(default)]
    pub account: String,
    /// After this nothing can come from it any more.
    pub until: i64,
    /// Runpod said no pod came of it. Looked for all the same, but it costs the budget nothing.
    #[serde(default)]
    pub nothing: bool,
    /// Keep the reservation if its run falls out of history before cleanup finishes.
    #[serde(default)]
    pub reserved_usd: Option<f64>,
    #[serde(default)]
    pub volume_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Store {
    pub install: String,
    pub has_key: bool,
    /// The Runpod account of the saved key. What was learned and made belongs to it.
    pub account: String,
    pub setups: Vec<Setup>,
    /// Written once: a removed first setup stays removed.
    pub seeded: bool,
    pub pictures_seeded: bool,
    pub quotes: Vec<Quote>,
    pub asks: Vec<Ask>,
    pub budget: Option<Budget>,
    pub together_usd: f64,
    /// Oldest first. A confirmed stop moves the run to past in the same change.
    pub runs: Vec<Run>,
    pub past: Vec<Run>,
    pub volumes: Vec<OwnVolume>,
    pub loose: Vec<Loose>,
    pub self_stop_proven: bool,
}

impl Default for Store {
    fn default() -> Self {
        Self {
            install: String::new(),
            has_key: false,
            account: String::new(),
            setups: vec![],
            seeded: false,
            pictures_seeded: false,
            quotes: vec![],
            asks: vec![],
            budget: None,
            together_usd: 40.0,
            runs: vec![],
            past: vec![],
            volumes: vec![],
            loose: vec![],
            self_stop_proven: false,
        }
    }
}

impl Store {
    pub fn live(&self, id: &str) -> Option<&Run> {
        self.runs.iter().find(|r| r.id == id && !r.phase.over())
    }

    pub fn live_mut(&mut self, id: &str) -> Option<&mut Run> {
        self.runs.iter_mut().find(|r| r.id == id && !r.phase.over())
    }

    /// Missing ids are safe only if there is no choice to make. Never redirect a stale id.
    pub fn select(&self, id: Option<&str>) -> Result<&Run, String> {
        if let Some(id) = id {
            return self
                .live(id)
                .ok_or_else(|| "That run is already over".into());
        }
        match self.runs.as_slice() {
            [run] => Ok(run),
            [] => Err("No Runpod runs are on.".into()),
            runs => {
                let choices = runs
                    .iter()
                    .map(|r| format!("{} ({})", r.id, r.quote.setup.model))
                    .collect::<Vec<_>>()
                    .join(", ");
                Err(format!("Choose a run by id. Runs on now: {choices}."))
            }
        }
    }

    pub fn prune(&mut self, now: i64) {
        self.quotes.retain(|q| q.expires_at > now);
        self.quotes.sort_by_key(|q| q.made_at);
        self.quotes.drain(..self.quotes.len().saturating_sub(8));
        self.asks.retain(|ask| {
            ask.expires_at > now
                && self
                    .runs
                    .iter()
                    .any(|run| run.id == ask.run_id && !run.phase.over())
        });
    }

    pub fn put_quote(&mut self, quote: Quote) {
        self.quotes.retain(|q| q.chat != quote.chat);
        self.quotes.push(quote);
    }

    pub fn remove_volume(&mut self, id: &str) {
        self.volumes
            .retain(|v| v.account != self.account || v.id.as_deref() != Some(id));
        self.quotes.retain(|q| q.volume_id.as_deref() != Some(id));
    }

    pub fn volume_pending(&self, id: &str) -> bool {
        self.loose
            .iter()
            .filter(|l| !l.nothing && l.account == self.account)
            .any(|l| {
                l.volume_id.as_deref() == Some(id)
                    || self
                        .past
                        .iter()
                        .any(|r| r.id == l.run && r.quote.volume_id.as_deref() == Some(id))
            })
    }

    pub fn change_account(&mut self, account: Option<String>) {
        self.has_key = account.is_some();
        if account.as_ref() != Some(&self.account) {
            self.quotes.clear();
            self.asks.clear();
            self.clear_budget();
        }
        if let Some(account) = account {
            if self.account != account {
                self.self_stop_proven = false;
                self.account = account;
            }
        }
    }

    pub fn clear_budget(&mut self) {
        self.budget = None;
        for run in &mut self.runs {
            run.started_by_budget = false;
        }
    }

    pub fn set_budget(&mut self, amount_usd: f64, now: i64) -> Result<(), String> {
        if !self.has_key || self.account.trim().is_empty() {
            return Err(super::NO_KEY.into());
        }
        rules::check_budget(amount_usd)?;
        let budget = Budget {
            id: uuid::Uuid::new_v4().simple().to_string(),
            account: self.account.clone(),
            amount_usd,
            set_at: now,
            settled_usd: 0.0,
        };
        for run in &mut self.runs {
            rules::check_run_amounts(run)?;
            run.started_by_budget = false;
            if run.agent_usd > 0.0 {
                run.budget_id = Some(budget.id.clone());
            }
        }
        self.budget = Some(budget);
        Ok(())
    }

    pub fn budget_view(&self) -> Result<Option<BudgetView>, String> {
        self.budget
            .as_ref()
            .filter(|b| {
                self.has_key && !self.account.trim().is_empty() && b.account == self.account
            })
            .map(|b| {
                let runs: Vec<Run> = self
                    .runs
                    .iter()
                    .chain(&self.past)
                    .map(|r| self.worst(r))
                    .collect();
                rules::budget_view(b, &runs)
            })
            .transpose()
    }

    /// A pod that never answered may have run up a bill no one saw, so its run counts as if it
    /// used all it was allowed.
    fn uncertain(&self, run: &Run) -> bool {
        run.unseen || self.loose.iter().any(|l| l.run == run.id && !l.nothing)
    }

    fn worst(&self, run: &Run) -> Run {
        let mut run = run.clone();
        if self.uncertain(&run) {
            run.spent_usd = run.spent_usd.max(run.limit_usd);
        }
        run
    }

    pub fn set_together(&mut self, limit: f64) -> Result<(), String> {
        valid_together(limit)?;
        self.together_usd = limit;
        Ok(())
    }

    /// Count each unanswered run once even if several calls are outstanding.
    pub fn together(&self) -> Together {
        let mut counted = HashSet::new();
        let mut amounts = Vec::new();
        for run in self.runs.iter().chain(&self.past) {
            counted.insert(&run.id);
            if self.uncertain(run) {
                amounts.push(run.limit_usd.max(run.spent_usd));
            } else if !run.phase.over() {
                amounts.push(run.limit_usd);
            }
        }
        for loose in &self.loose {
            if !loose.nothing && counted.insert(&loose.run) {
                // An old file may have lost the card already. Assume the maximum until checked.
                amounts.push(loose.reserved_usd.unwrap_or(500.));
            }
        }
        let used = rules::reserved_cents(amounts);
        Together {
            limit_usd: self.together_usd,
            used_usd: used as f64 / 100.0,
            left_usd: cents(self.together_usd).saturating_sub(used) as f64 / 100.0,
        }
    }

    /// For a raise, count only the difference. A lower setting never stops existing runs.
    pub fn check_together(&self, previous: f64, limit: f64) -> Result<(), String> {
        // An invalid setting on disk must block new spending without blocking supervision.
        valid_together(self.together_usd)?;
        let view = self.together();
        let others = cents(view.used_usd).saturating_sub(cents(previous));
        if others.saturating_add(cents(limit)) > cents(view.limit_usd) {
            return Err(format!(
                "The together limit is ${:.2}, with ${:.2} in use. Change it on the Runpod page.",
                view.limit_usd, view.used_usd
            ));
        }
        Ok(())
    }

    pub fn archive(&mut self, run: Run) -> Result<(), String> {
        self.past.insert(0, run);
        while self.past.len() > PAST_RUNS {
            let oldest = self.worst(self.past.last().unwrap());
            if let Some(budget) = self.budget.as_mut() {
                budget.settled_usd = rules::settle(budget, &oldest)?;
            }
            for loose in self
                .loose
                .iter_mut()
                .filter(|l| l.run == oldest.id && !l.nothing)
            {
                loose.reserved_usd = Some(oldest.spent_usd);
                loose.volume_id = oldest.quote.volume_id.clone();
            }
            self.past.pop();
        }
        Ok(())
    }

    /// Until when Runpod may still show storage for this model that it never answered about.
    pub fn storage_pending(&self, model: &str, wait: i64) -> Option<i64> {
        let open =
            |v: &&OwnVolume| v.id.is_none() && v.account == self.account && v.made_for == model;
        let until = self.volumes.iter().filter(open).map(|v| v.asked_at + wait);
        until.max()
    }

    /// Storage to use again: with the whole model, or else with room for it where its download
    /// did not finish. A second one would cost every month too.
    pub fn storage_for(&self, model: &str, needed_gb: u32) -> Option<&OwnVolume> {
        let ours = |v: &&OwnVolume| v.id.is_some() && v.account == self.account;
        let whole = |v: &&OwnVolume| v.models.iter().any(|m| m == model);
        let part =
            |v: &&OwnVolume| v.models.is_empty() && v.made_for == model && v.size_gb >= needed_gb;
        let mut all = self.volumes.iter().filter(ours);
        all.clone().find(whole).or_else(|| all.find(part))
    }
}

fn cents(usd: f64) -> u128 {
    (usd * 100.0).round() as u128
}

fn valid_together(limit: f64) -> Result<(), String> {
    if !(0.50..=500.0).contains(&limit) || cents(limit) as f64 / 100.0 != limit {
        return Err(
            "Set the together limit on the Runpod page from $0.50 to $500 in whole cents.".into(),
        );
    }
    Ok(())
}

// Older builds ignore unknown fields, but require `run` to be null or an actual Run.
// A version tag there makes them refuse the file and warn about running pods.
const MULTI: &str = "requires-multiple-runs";

pub(super) fn decode(bytes: &[u8]) -> Result<Store, String> {
    let damaged = "Clupiler's Runpod file is damaged. Check runpod.io for running pods.";
    let mut file: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| damaged)?;
    let old = file.as_object_mut().ok_or(damaged)?.remove("run");
    let mut store: Store = serde_json::from_value(file.clone()).map_err(|_| damaged)?;
    if let Some(value) = old.filter(|v| !v.is_null()) {
        if value == MULTI {
            if file.get("runs").is_none() {
                return Err(damaged.into());
            }
        } else {
            let mut run: Run = serde_json::from_value(value).map_err(|_| damaged)?;
            run.legacy_model_key = true;
            run.local_port =
                serde_json::from_value(file["localPort"].clone()).map_err(|_| damaged)?;
            run.started_by_budget = file["startedByBudget"].as_str() == Some(&run.id);
            run.self_stop_proven = store.self_stop_proven;
            if run.phase.over() {
                store.archive(run)?;
            } else {
                store.runs.insert(0, run);
            }
        }
    }
    Ok(store)
}

/// An unreadable file is an error, never an empty store: it may name a pod that still costs money.
pub fn read(path: &Path) -> Result<Store, String> {
    match std::fs::read(path) {
        Ok(bytes) => decode(&bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Store::default()),
        Err(error) => Err(format!("Could not read Clupiler's Runpod file: {error}")),
    }
}

pub fn write(path: &Path, store: &Store) -> Result<(), String> {
    let parent = path.parent().ok_or("Missing Runpod folder")?;
    private_dir(parent)?;
    #[derive(Serialize)]
    struct File<'a> {
        run: &'static str,
        #[serde(flatten)]
        store: &'a Store,
    }
    let bytes = serde_json::to_vec(&File { run: MULTI, store }).map_err(|e| e.to_string())?;
    write_private(path, &bytes)
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    let result = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result.map_err(|e: std::io::Error| format!("Could not save Clupiler's Runpod file: {e}"))
}

/// Where secrets live. Test runs never touch the real Keychain.
pub enum Secrets {
    Keychain(&'static str),
    File(PathBuf),
}

pub const ACCOUNT_KEY: &str = "account-key";
pub const MODEL_KEY: &str = "model-key";

pub fn model_key(id: &str) -> String {
    format!("{MODEL_KEY}-{id}")
}

impl Secrets {
    pub fn get(&self, name: &str) -> Result<Option<String>, String> {
        match self {
            Self::Keychain(service) => {
                let entry = keyring::Entry::new(service, name)
                    .map_err(|_| "Could not open the Keychain")?;
                match entry.get_password() {
                    Ok(value) => Ok(Some(value)),
                    Err(keyring::Error::NoEntry) => Ok(None),
                    Err(_) => Err("Could not read the Runpod key from the Keychain".into()),
                }
            }
            Self::File(dir) => match std::fs::read_to_string(dir.join(name)) {
                Ok(value) => Ok(Some(value)),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(error.to_string()),
            },
        }
    }

    pub fn set(&self, name: &str, value: &str) -> Result<(), String> {
        match self {
            Self::Keychain(service) => keyring::Entry::new(service, name)
                .and_then(|entry| entry.set_password(value))
                .map_err(|_| "Could not save to the Keychain".into()),
            Self::File(dir) => {
                private_dir(dir)?;
                write_private(&dir.join(name), value.as_bytes())
            }
        }
    }

    pub fn remove(&self, name: &str) -> Result<(), String> {
        match self {
            Self::Keychain(service) => match keyring::Entry::new(service, name)
                .and_then(|entry| entry.delete_credential())
            {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(_) => Err("Could not remove the Runpod key from the Keychain".into()),
            },
            Self::File(dir) => match std::fs::remove_file(dir.join(name)) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    Err(error.to_string())
                }
                _ => Ok(()),
            },
        }
    }
}
