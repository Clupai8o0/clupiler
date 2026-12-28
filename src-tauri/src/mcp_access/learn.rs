//! Discovery is answered in Rust, before there is an app event. Apply the
//! same client folders and project overrides as operatorProjectClient.
use super::{Client, Learn};
use crate::operator_policy::operator_path_canonical;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
    version: Option<u32>,
    #[serde(default)]
    client_folders: Vec<String>,
    #[serde(default)]
    projects: BTreeMap<String, Rule>,
}

#[derive(Clone, Copy, Deserialize)]
struct Rule {
    client: Option<bool>,
}

fn key(path: &str) -> String {
    let path = path.trim_end_matches('/');
    if path.starts_with("\\\\") || path.starts_with("//") || path.as_bytes().get(1) == Some(&b':') {
        return path.replace('\\', "/").trim_end_matches('/').to_lowercase();
    }
    path.to_owned()
}

impl Policy {
    fn is_client(&self, path: &str) -> bool {
        let path = key(path);
        let folded = path.to_lowercase();
        let rule = self.projects.get(&path).or_else(|| {
            self.projects
                .iter()
                .find(|(k, _)| k.to_lowercase() == folded)
                .map(|(_, rule)| rule)
        });
        rule.and_then(|r| r.client).unwrap_or_else(|| {
            self.client_folders.iter().any(|folder| {
                let folder = key(folder).to_lowercase();
                folded == folder || folded.starts_with(&format!("{folder}/"))
            })
        })
    }

    fn blocks(mut self, projects: &[String]) -> bool {
        self.projects = self
            .projects
            .into_iter()
            .map(|(k, v)| (key(&k), v))
            .collect();
        if self.version.unwrap_or(1) != 1 || projects.iter().any(|p| self.is_client(p)) {
            return true;
        }
        // As withCanonicalPaths does: what a folder's own rule says about
        // privacy wins, also when only its letter case differs. A link marked
        // private makes the folder behind it private, and one marked "not
        // private" does not open it.
        let mut links = Vec::new();
        for (path, rule) in self.projects.clone() {
            let real = key(&operator_path_canonical(path.clone()));
            if real.to_lowercase() == path.to_lowercase() {
                self.projects.entry(real).or_insert(rule);
            } else {
                links.push((real, rule));
            }
        }
        let said: Vec<String> = self
            .projects
            .iter()
            .filter(|(_, rule)| rule.client.is_some())
            .map(|(path, _)| path.clone())
            .collect();
        for (real, rule) in links {
            if said.contains(&real) {
                continue;
            }
            let twin = self.projects.entry(real).or_insert(Rule { client: None });
            if rule.client == Some(true) {
                twin.client = rule.client;
            }
        }
        for folder in self.client_folders.clone() {
            self.client_folders.push(operator_path_canonical(folder));
        }
        projects
            .iter()
            .any(|p| self.is_client(&operator_path_canonical(p.clone())))
    }
}

pub(super) fn effective(dir: &Path, client: &Client) -> Learn {
    if client.learn == Learn::Off || client.projects.is_empty() {
        return client.learn;
    }
    let bytes = match std::fs::read(dir.join("operator-policy.json")) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return client.learn,
        Err(_) => return Learn::Off,
    };
    if serde_json::from_slice::<Policy>(&bytes).is_ok_and(|policy| !policy.blocks(&client.projects))
    {
        client.learn
    } else {
        Learn::Off
    }
}
