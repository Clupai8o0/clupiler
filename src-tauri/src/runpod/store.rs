//! What survives a crash: `runpod/runpod.json`, and the secrets in the Keychain.
use super::link::private_dir;
use super::rules;
use super::types::{Ask, Budget, BudgetView, Quote, Run, Setup};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

pub const PAST_RUNS: usize = 20;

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
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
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
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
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
    /// A raise or a budget change can give a run this budget's id without starting it.
    pub started_by_budget: Option<String>,
    pub run: Option<Run>,
    pub past: Vec<Run>,
    pub volumes: Vec<OwnVolume>,
    pub loose: Vec<Loose>,
    pub self_stop_proven: bool,
    pub local_port: Option<u16>,
}

impl Store {
    pub fn prune(&mut self, now: i64) {
        self.quotes.retain(|q| q.expires_at > now);
        self.quotes.sort_by_key(|q| q.made_at);
        self.quotes.drain(..self.quotes.len().saturating_sub(8));
        self.asks.retain(|ask| {
            ask.expires_at > now
                && self
                    .run
                    .as_ref()
                    .is_some_and(|run| run.id == ask.run_id && !run.phase.over())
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
        self.started_by_budget = None;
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
        if let Some(run) = self.run.as_mut().filter(|run| !run.phase.over()) {
            rules::check_run_amounts(run)?;
            if run.agent_usd > 0.0 {
                run.budget_id = Some(budget.id.clone());
            }
        }
        self.started_by_budget = None;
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
                    .run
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
    fn worst(&self, run: &Run) -> Run {
        let mut run = run.clone();
        if run.unseen || self.loose.iter().any(|l| l.run == run.id && !l.nothing) {
            run.spent_usd = run.spent_usd.max(run.limit_usd);
        }
        run
    }

    pub fn archive(&mut self, run: Run) -> Result<(), String> {
        self.past.insert(0, run);
        while self.past.len() > PAST_RUNS {
            let oldest = self.worst(self.past.last().unwrap());
            if let Some(budget) = self.budget.as_mut() {
                budget.settled_usd = rules::settle(budget, &oldest)?;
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

/// An unreadable file is an error, never an empty store: it may name a pod that still costs money.
pub fn read(path: &Path) -> Result<Store, String> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| {
            "Clupiler's Runpod file is damaged. Check runpod.io for running pods.".into()
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Store::default()),
        Err(error) => Err(format!("Could not read Clupiler's Runpod file: {error}")),
    }
}

pub fn write(path: &Path, store: &Store) -> Result<(), String> {
    let parent = path.parent().ok_or("Missing Runpod folder")?;
    private_dir(parent)?;
    write_private(path, &serde_json::to_vec(store).map_err(|e| e.to_string())?)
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
