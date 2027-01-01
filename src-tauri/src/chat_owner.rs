//! One workspace window owns each chat; others view and relay actions through it.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewWindow};

use crate::window::is_workspace_window;

const CHANGED: &str = "chat_owner_changed";
const VIEWERS: &str = "chat_owner_viewers";
const VIEW: &str = "chat_owner_view";
const REQUEST: &str = "chat_owner_request";

const RELEASED_FAIL: &str = "The window that ran this chat let it go. Try again.";
const CLOSED_FAIL: &str = "That window was closed.";
const STILL_WORKING: &str = "The other window is still working on this. It may still go through.";
pub const RUNS_ELSEWHERE: &str = "Another window runs this chat.";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    pub chat_id: String,
    pub owner: String,
    pub mine: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<Value>,
    /// Another window ran this chat since this one last did, so what this
    /// window still has of it in memory is out of date.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub moved: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub id: u32,
    pub chat_id: String,
    pub action: Value,
    pub from: String,
}

struct Pending {
    id: u32,
    chat_id: String,
    from: String,
    to: String,
    action: Value,
    taken: bool,
    reply: Option<mpsc::Sender<Result<Value, String>>>,
}

#[derive(Default)]
struct Inner {
    owners: HashMap<String, String>,
    /// The window that last ran each chat, kept after it lets go.
    last_owner: HashMap<String, String>,
    viewers: HashMap<String, BTreeSet<String>>,
    last: HashMap<String, Value>,
    pending: VecDeque<Pending>,
    counter: u32,
}

#[derive(Default)]
pub struct ReleaseEmit {
    pub viewer_null: Vec<(String, Vec<String>)>,
    pub owner_counts: Vec<(String, String, usize)>,
}

#[derive(Default)]
pub struct Closed {
    pub viewer_null: Vec<(String, Vec<String>)>,
    pub owner_counts: Vec<(String, String, usize)>,
}

impl Inner {
    fn cleanup_dead_owner(&mut self, chat_id: &str, dead: &str) {
        if self.owners.get(chat_id).map(String::as_str) != Some(dead) {
            return;
        }
        self.owners.remove(chat_id);
        self.last.remove(chat_id);
        self.fail_pending_to(dead, Some(chat_id), CLOSED_FAIL);
    }

    fn fail_pending_to(&mut self, to: &str, chat_id: Option<&str>, message: &str) {
        let message = message.to_owned();
        self.pending.retain(|p| {
            if p.to != to {
                return true;
            }
            if let Some(chat_id) = chat_id {
                if p.chat_id != chat_id {
                    return true;
                }
            }
            if let Some(reply) = &p.reply {
                let _ = reply.send(Err(message.clone()));
            }
            false
        });
    }

    /// What a window asked other windows for is still theirs to do once it
    /// is gone (a message sent just before it closed): only the answer has
    /// nobody left to go to.
    fn orphan_pending_from(&mut self, from: &str) {
        for pending in &mut self.pending {
            if pending.from == from {
                pending.reply = None;
            }
        }
    }

    fn viewer_count(&self, chat_id: &str) -> usize {
        self.viewers.get(chat_id).map(BTreeSet::len).unwrap_or(0)
    }

    pub fn claim(
        &mut self,
        label: &str,
        ids: &[String],
        alive: &dyn Fn(&str) -> bool,
    ) -> (Vec<Claim>, Vec<(String, String, usize)>) {
        let mut claims = Vec::with_capacity(ids.len());
        let mut counts = Vec::new();
        for chat_id in ids {
            let owner_alive = self
                .owners
                .get(chat_id)
                .filter(|owner| alive(owner.as_str()));
            if let Some(owner) = owner_alive {
                let owner = owner.clone();
                if owner == label {
                    claims.push(Claim {
                        chat_id: chat_id.clone(),
                        owner: owner.clone(),
                        mine: true,
                        state: None,
                        moved: false,
                    });
                } else {
                    self.viewers
                        .entry(chat_id.clone())
                        .or_default()
                        .insert(label.to_owned());
                    // Told every time, not only when the number changes: a
                    // window that showed this chat before its owner did has
                    // no state yet, and this is what makes the owner send it.
                    counts.push((owner.clone(), chat_id.clone(), self.viewer_count(chat_id)));
                    claims.push(Claim {
                        chat_id: chat_id.clone(),
                        owner,
                        mine: false,
                        state: self.last.get(chat_id).cloned(),
                        moved: false,
                    });
                }
            } else {
                if let Some(dead) = self.owners.get(chat_id).cloned() {
                    self.cleanup_dead_owner(chat_id, &dead);
                }
                self.owners
                    .insert(chat_id.clone(), label.to_owned());
                let moved = self
                    .last_owner
                    .insert(chat_id.clone(), label.to_owned())
                    .is_some_and(|before| before != label);
                if let Some(set) = self.viewers.get_mut(chat_id) {
                    set.remove(label);
                }
                // The windows that showed it under the last owner still do.
                let left = self.viewer_count(chat_id);
                if left > 0 {
                    counts.push((label.to_owned(), chat_id.clone(), left));
                }
                claims.push(Claim {
                    chat_id: chat_id.clone(),
                    owner: label.to_owned(),
                    mine: true,
                    state: None,
                    moved,
                });
            }
        }
        (claims, counts)
    }

    pub fn release(&mut self, label: &str, ids: &[String]) -> ReleaseEmit {
        let mut out = ReleaseEmit::default();
        for chat_id in ids {
            if self.owners.get(chat_id).map(String::as_str) == Some(label) {
                self.owners.remove(chat_id);
                self.last.remove(chat_id);
                self.fail_pending_to(label, Some(chat_id), RELEASED_FAIL);
                let viewers: Vec<_> = self
                    .viewers
                    .get(chat_id)
                    .map(|s| s.iter().cloned().collect())
                    .unwrap_or_default();
                if !viewers.is_empty() {
                    out.viewer_null
                        .push((chat_id.clone(), viewers));
                }
            } else if let Some(set) = self.viewers.get_mut(chat_id) {
                if set.remove(label) {
                    if let Some(owner) = self.owners.get(chat_id).cloned() {
                        let count = set.len();
                        out.owner_counts
                            .push((owner, chat_id.clone(), count));
                    }
                }
            }
        }
        out
    }

    pub fn publish(
        &mut self,
        label: &str,
        chat_id: &str,
        state: Value,
    ) -> Result<Vec<String>, String> {
        if self.owners.get(chat_id).map(String::as_str) != Some(label) {
            return Err("This window does not own that chat.".into());
        }
        self.last.insert(chat_id.to_owned(), state);
        Ok(self
            .viewers
            .get(chat_id)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default())
    }

    pub fn enqueue(
        &mut self,
        from: &str,
        chat_id: &str,
        action: Value,
        reply: Option<mpsc::Sender<Result<Value, String>>>,
    ) -> Result<(String, u32), String> {
        let owner = self
            .owners
            .get(chat_id)
            .cloned()
            .ok_or_else(|| "No window runs this chat.".to_owned())?;
        if owner == from {
            return Err("This window owns that chat.".into());
        }
        self.counter = self.counter.wrapping_add(1);
        let id = self.counter;
        self.pending.push_back(Pending {
            id,
            chat_id: chat_id.to_owned(),
            from: from.to_owned(),
            to: owner.clone(),
            action,
            taken: false,
            reply,
        });
        Ok((owner, id))
    }

    pub fn take(&mut self, label: &str) -> Vec<Request> {
        let mut out = Vec::new();
        for pending in &mut self.pending {
            if pending.to == label && !pending.taken {
                pending.taken = true;
                out.push(Request {
                    id: pending.id,
                    chat_id: pending.chat_id.clone(),
                    action: pending.action.clone(),
                    from: pending.from.clone(),
                });
            }
        }
        out
    }

    pub fn reply(&mut self, label: &str, id: u32, result: Result<Value, String>) -> bool {
        let Some(index) = self
            .pending
            .iter()
            .position(|p| p.id == id && p.to == label)
        else {
            return false;
        };
        if let Some(reply) = self.pending.remove(index).and_then(|p| p.reply) {
            let _ = reply.send(result);
        }
        true
    }

    /// Drops a request nobody answered in time. True when its owner had
    /// already picked it up, so it may still be carried out.
    pub fn expire(&mut self, id: u32) -> bool {
        let taken = self.pending.iter().any(|p| p.id == id && p.taken);
        self.pending.retain(|p| p.id != id);
        taken
    }

    pub fn window_closed(&mut self, label: &str) -> Closed {
        self.leave(label, &[])
    }

    /// A window's page started again (a reload keeps the label): it lets go of
    /// everything but the chats it is about to claim, and what other windows
    /// asked its old page for is answered as lost.
    pub fn page_restarted(&mut self, label: &str, keep: &[String]) -> Closed {
        self.leave(label, keep)
    }

    fn leave(&mut self, label: &str, keep: &[String]) -> Closed {
        let mut out = Closed::default();
        let owned: Vec<_> = self
            .owners
            .iter()
            .filter(|(id, owner)| owner.as_str() == label && !keep.contains(id))
            .map(|(id, _)| id.clone())
            .collect();
        for chat_id in owned {
            self.owners.remove(&chat_id);
            self.last.remove(&chat_id);
            let viewers: Vec<_> = self
                .viewers
                .get(&chat_id)
                .map(|s| s.iter().cloned().collect())
                .unwrap_or_default();
            if !viewers.is_empty() {
                out.viewer_null.push((chat_id, viewers));
            }
        }
        let viewer_chats: Vec<_> = self
            .viewers
            .iter()
            .filter(|(_, set)| set.contains(label))
            .map(|(id, _)| id.clone())
            .collect();
        for chat_id in viewer_chats {
            if let Some(set) = self.viewers.get_mut(&chat_id) {
                set.remove(label);
                if let Some(owner) = self.owners.get(&chat_id).cloned() {
                    out.owner_counts
                        .push((owner, chat_id, set.len()));
                }
            }
        }
        self.fail_pending_to(label, None, CLOSED_FAIL);
        self.orphan_pending_from(label);
        out
    }

    pub fn watched(&self, label: &str) -> HashMap<String, usize> {
        self.owners
            .iter()
            .filter(|(_, owner)| owner.as_str() == label)
            .filter_map(|(chat_id, _)| {
                let count = self.viewer_count(chat_id);
                (count > 0).then(|| (chat_id.clone(), count))
            })
            .collect()
    }

    /// A window is about to save or delete a chat: false when another open
    /// window runs it. With no window running it (a chat renamed or deleted
    /// from a list of chats) the writer counts as the last to have had it,
    /// so a window that kept a copy from before is told the chat moved and
    /// reads it again instead of saving that copy back. Asked and noted in
    /// one step: a window that claims the chat right after is told so too.
    pub fn begin_write(
        &mut self,
        label: &str,
        chat_id: &str,
        alive: &dyn Fn(&str) -> bool,
    ) -> bool {
        match self.owners.get(chat_id) {
            Some(owner) if owner.as_str() == label => true,
            Some(owner) if alive(owner.as_str()) => false,
            _ => {
                self.last_owner
                    .insert(chat_id.to_owned(), label.to_owned());
                true
            }
        }
    }

    /// Whether another window that is still open owns this chat.
    pub fn runs_elsewhere(
        &self,
        label: &str,
        chat_id: &str,
        alive: &dyn Fn(&str) -> bool,
    ) -> bool {
        match self.owners.get(chat_id) {
            Some(owner) => owner.as_str() != label && alive(owner.as_str()),
            None => false,
        }
    }

    /// Whether what is saved beside a chat is another window's to write: one
    /// that is open runs the chat, or one ran it after this window last did.
    /// A write this window still had waiting is then older than what that
    /// window saved.
    pub fn state_is_anothers(
        &self,
        label: &str,
        chat_id: &str,
        alive: &dyn Fn(&str) -> bool,
    ) -> bool {
        match self.owners.get(chat_id) {
            Some(owner) if owner.as_str() == label => false,
            Some(owner) if alive(owner.as_str()) => true,
            _ => self
                .last_owner
                .get(chat_id)
                .is_some_and(|last| last.as_str() != label),
        }
    }

    /// The chats other open windows own.
    pub fn owned_elsewhere(
        &self,
        label: &str,
        alive: &dyn Fn(&str) -> bool,
    ) -> std::collections::HashSet<String> {
        self.owners
            .iter()
            .filter(|(_, owner)| owner.as_str() != label && alive(owner.as_str()))
            .map(|(chat_id, _)| chat_id.clone())
            .collect()
    }
}

pub struct ChatOwners(Mutex<Inner>);

impl Default for ChatOwners {
    fn default() -> Self {
        Self(Mutex::new(Inner::default()))
    }
}

pub fn runs_elsewhere(app: &AppHandle, label: &str, chat_id: &str) -> bool {
    let Some(owners) = app.try_state::<ChatOwners>() else {
        return false;
    };
    let live: std::collections::HashSet<_> = app.webview_windows().keys().cloned().collect();
    let inner = owners.0.lock().unwrap();
    let result = inner.runs_elsewhere(label, chat_id, &|l| live.contains(l));
    result
}

pub fn begin_write(app: &AppHandle, label: &str, chat_id: &str) -> bool {
    let Some(owners) = app.try_state::<ChatOwners>() else {
        return true;
    };
    let live: std::collections::HashSet<_> = app.webview_windows().keys().cloned().collect();
    let mut inner = owners.0.lock().unwrap();
    let result = inner.begin_write(label, chat_id, &|l| live.contains(l));
    result
}

pub fn state_is_anothers(app: &AppHandle, label: &str, chat_id: &str) -> bool {
    let Some(owners) = app.try_state::<ChatOwners>() else {
        return false;
    };
    let live: std::collections::HashSet<_> = app.webview_windows().keys().cloned().collect();
    let inner = owners.0.lock().unwrap();
    let result = inner.state_is_anothers(label, chat_id, &|l| live.contains(l));
    result
}

pub fn owned_elsewhere(app: &AppHandle, label: &str) -> std::collections::HashSet<String> {
    let Some(owners) = app.try_state::<ChatOwners>() else {
        return std::collections::HashSet::new();
    };
    let live: std::collections::HashSet<_> = app.webview_windows().keys().cloned().collect();
    let inner = owners.0.lock().unwrap();
    let result = inner.owned_elsewhere(label, &|l| live.contains(l));
    result
}

fn workspace(window: &WebviewWindow) -> Result<(), String> {
    if is_workspace_window(window.label()) {
        Ok(())
    } else {
        Err("This action belongs to a workspace.".into())
    }
}

fn emit_release(app: &AppHandle, emit: ReleaseEmit) {
    for (chat_id, viewers) in emit.viewer_null {
        for viewer in viewers {
            let _ = app.emit_to(
                EventTarget::webview_window(&viewer),
                CHANGED,
                serde_json::json!({ "chatId": chat_id, "owner": serde_json::Value::Null }),
            );
        }
    }
    for (owner, chat_id, viewers) in emit.owner_counts {
        let _ = app.emit_to(
            EventTarget::webview_window(&owner),
            VIEWERS,
            serde_json::json!({ "chatId": chat_id, "viewers": viewers }),
        );
    }
}

fn emit_closed(app: &AppHandle, closed: Closed) {
    for (chat_id, viewers) in closed.viewer_null {
        for viewer in viewers {
            let _ = app.emit_to(
                EventTarget::webview_window(&viewer),
                CHANGED,
                serde_json::json!({ "chatId": chat_id, "owner": serde_json::Value::Null }),
            );
        }
    }
    for (owner, chat_id, viewers) in closed.owner_counts {
        let _ = app.emit_to(
            EventTarget::webview_window(&owner),
            VIEWERS,
            serde_json::json!({ "chatId": chat_id, "viewers": viewers }),
        );
    }
}

#[tauri::command]
pub fn chat_owner_claim(
    app: AppHandle,
    window: WebviewWindow,
    ids: Vec<String>,
    fresh: Option<bool>,
) -> Result<Vec<Claim>, String> {
    workspace(&window)?;
    let label = window.label().to_owned();
    let live: std::collections::HashSet<_> = app.webview_windows().keys().cloned().collect();
    let (claims, counts, left) = {
        let owners = app.state::<ChatOwners>();
        let mut inner = owners.0.lock().unwrap();
        let left = fresh
            .unwrap_or(false)
            .then(|| inner.page_restarted(&label, &ids));
        let (claims, counts) = inner.claim(&label, &ids, &|l| live.contains(l));
        (claims, counts, left)
    };
    if let Some(left) = left {
        emit_closed(&app, left);
    }
    for (owner, chat_id, viewers) in counts {
        let _ = app.emit_to(
            EventTarget::webview_window(&owner),
            VIEWERS,
            serde_json::json!({ "chatId": chat_id, "viewers": viewers }),
        );
    }
    Ok(claims)
}

#[tauri::command]
pub fn chat_owner_release(
    app: AppHandle,
    window: WebviewWindow,
    ids: Vec<String>,
) -> Result<(), String> {
    workspace(&window)?;
    let emit = app
        .state::<ChatOwners>()
        .0
        .lock()
        .unwrap()
        .release(window.label(), &ids);
    emit_release(&app, emit);
    Ok(())
}

#[tauri::command]
pub fn chat_owner_publish(
    app: AppHandle,
    window: WebviewWindow,
    chat_id: String,
    state: Value,
) -> Result<usize, String> {
    workspace(&window)?;
    if state.to_string().len() > 32 * 1024 * 1024 {
        return Err("That message is too large.".into());
    }
    let (viewers, snapshot) = {
        let owners = app.state::<ChatOwners>();
        let mut inner = owners.0.lock().unwrap();
        let viewers = inner.publish(window.label(), &chat_id, state)?;
        let snapshot = inner.last.get(&chat_id).cloned();
        (viewers, snapshot)
    };
    let count = viewers.len();
    if let Some(state) = snapshot {
        for viewer in viewers {
            let _ = app.emit_to(
                EventTarget::webview_window(&viewer),
                VIEW,
                serde_json::json!({ "chatId": chat_id, "state": state }),
            );
        }
    }
    Ok(count)
}

#[tauri::command]
pub async fn chat_owner_action(
    app: AppHandle,
    window: WebviewWindow,
    chat_id: String,
    action: Value,
) -> Result<Value, String> {
    workspace(&window)?;
    if action.to_string().len() > 32 * 1024 * 1024 {
        return Err("That message is too large.".into());
    }
    let (sender, receiver) = mpsc::channel();
    let (owner, id) = {
        let owners = app.state::<ChatOwners>();
        let mut inner = owners.0.lock().unwrap();
        let queued = inner.enqueue(window.label(), &chat_id, action, Some(sender))?;
        queued
    };
    let _ = app.emit_to(EventTarget::webview_window(&owner), REQUEST, ());
    let (result, receiver) = tauri::async_runtime::spawn_blocking(move || {
        let result = receiver.recv_timeout(Duration::from_secs(30));
        (result, receiver)
    })
    .await
    .map_err(|e| e.to_string())?;
    match result {
        Ok(reply) => reply,
        // This window's page went away while it waited. The request stays
        // with the owner, who may not have picked it up yet.
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(CLOSED_FAIL.into()),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let owners = app.state::<ChatOwners>();
            let mut inner = owners.0.lock().unwrap();
            timed_out(&mut inner, id, &receiver)
        }
    }
}

/// What a window is told when its wait for the owner ran out. An answer the
/// owner gave in that same moment is in already (answers are given with the
/// list locked), and is what the window is told: "no answer" for a message
/// that was taken would have it sent a second time.
fn timed_out(
    inner: &mut Inner,
    id: u32,
    receiver: &mpsc::Receiver<Result<Value, String>>,
) -> Result<Value, String> {
    let taken = inner.expire(id);
    if let Ok(reply) = receiver.try_recv() {
        return reply;
    }
    if taken {
        Err(STILL_WORKING.into())
    } else {
        Err("The window that runs this chat did not answer.".into())
    }
}

/// Whether another open window runs this chat, for actions on a chat this
/// window has not opened (its row in the list).
#[tauri::command]
pub fn chat_owner_elsewhere(app: AppHandle, window: WebviewWindow, chat_id: String) -> bool {
    runs_elsewhere(&app, window.label(), &chat_id)
}

/// The chats other open windows run, for actions on many chats at once
/// (removing a project with its saved chats).
#[tauri::command]
pub fn chat_owner_all_elsewhere(app: AppHandle, window: WebviewWindow) -> Vec<String> {
    owned_elsewhere(&app, window.label()).into_iter().collect()
}

#[tauri::command]
pub fn chat_owner_take(app: AppHandle, window: WebviewWindow) -> Result<Vec<Request>, String> {
    workspace(&window)?;
    Ok(app
        .state::<ChatOwners>()
        .0
        .lock()
        .unwrap()
        .take(window.label()))
}

#[tauri::command]
pub fn chat_owner_reply(
    app: AppHandle,
    window: WebviewWindow,
    id: u32,
    result: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    workspace(&window)?;
    // A handler that returns nothing replies with null, and the asker must
    // still be let go: only an error message makes the reply a failure.
    let outcome = match (result, error) {
        (_, Some(message)) => Err(message),
        (Some(value), None) => Ok(value),
        (None, None) => Ok(Value::Null),
    };
    let _ = app
        .state::<ChatOwners>()
        .0
        .lock()
        .unwrap()
        .reply(window.label(), id, outcome);
    Ok(())
}

#[tauri::command]
pub fn chat_owner_watched(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<HashMap<String, usize>, String> {
    workspace(&window)?;
    Ok(app
        .state::<ChatOwners>()
        .0
        .lock()
        .unwrap()
        .watched(window.label()))
}

pub fn window_closed(app: &AppHandle, label: &str) {
    let closed = app
        .state::<ChatOwners>()
        .0
        .lock()
        .unwrap()
        .window_closed(label);
    emit_closed(app, closed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn always_alive(_: &str) -> bool {
        true
    }

    fn never_alive(_: &str) -> bool {
        false
    }

    #[test]
    fn chat_owner_first_claimer_owns_second_viewer_gets_published_state() {
        let mut inner = Inner::default();
        inner
            .publish("main", "c1", json!({"n": 1}))
            .unwrap_err();
        let (claims, _) = inner.claim("main", &["c1".into()], &always_alive);
        assert!(claims[0].mine);
        assert_eq!(claims[0].owner, "main");
        assert!(inner.publish("main", "c1", json!({"n": 1})).is_ok());
        let (claims, _) = inner.claim("w2", &["c1".into()], &always_alive);
        assert!(!claims[0].mine);
        assert_eq!(claims[0].owner, "main");
        assert_eq!(claims[0].state, Some(json!({"n": 1})));
    }

    #[test]
    fn chat_owner_claim_says_when_another_window_ran_the_chat_in_between() {
        let mut inner = Inner::default();
        let ids = ["c1".to_string()];
        let (claims, _) = inner.claim("main", &ids, &always_alive);
        assert!(!claims[0].moved, "nobody ran it before");
        inner.release("main", &ids);
        let (claims, _) = inner.claim("main", &ids, &always_alive);
        assert!(!claims[0].moved, "only this window ran it");
        inner.release("main", &ids);
        let (claims, _) = inner.claim("w2", &ids, &always_alive);
        assert!(claims[0].moved, "the first window ran it before the second");
        let (claims, _) = inner.claim("w2", &ids, &always_alive);
        assert!(!claims[0].moved, "told once: it still runs here");
        let (claims, _) = inner.claim("main", &ids, &always_alive);
        assert!(!claims[0].mine && !claims[0].moved);
        inner.release("w2", &ids);
        let (claims, _) = inner.claim("main", &ids, &always_alive);
        assert!(claims[0].mine && claims[0].moved, "the second window ran it since");
    }

    #[test]
    fn chat_owner_claim_from_a_closed_window_counts_as_moved() {
        let mut inner = Inner::default();
        let ids = ["c1".to_string()];
        inner.claim("gone", &ids, &always_alive);
        let (claims, _) = inner.claim("main", &ids, &never_alive);
        assert!(claims[0].mine && claims[0].moved);
    }

    #[test]
    fn chat_owner_reclaim_as_owner_keeps_ownership() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        let (claims, counts) = inner.claim("main", &["c1".into()], &always_alive);
        assert!(claims[0].mine);
        assert_eq!(counts.len(), 0);
    }

    #[test]
    fn chat_owner_dead_owner_passes_to_next_claimer_keeps_viewers() {
        let mut inner = Inner::default();
        inner.claim("dead", &["c1".into()], &always_alive);
        inner.claim("v1", &["c1".into()], &always_alive);
        inner.owners.insert("c1".into(), "dead".into());
        let (claims, _) = inner.claim("main", &["c1".into()], &never_alive);
        assert!(claims[0].mine);
        assert_eq!(claims[0].owner, "main");
        assert!(inner.viewers.get("c1").unwrap().contains("v1"));
    }

    #[test]
    fn chat_owner_new_owner_is_told_who_still_shows_the_chat() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        inner.claim("v1", &["c1".into()], &always_alive);
        inner.claim("v2", &["c1".into()], &always_alive);
        inner.release("main", &["c1".into()]);
        let (claims, counts) = inner.claim("v1", &["c1".into()], &always_alive);
        assert!(claims[0].mine);
        assert_eq!(counts, vec![("v1".to_string(), "c1".to_string(), 1)]);
        assert!(!inner.viewers.get("c1").unwrap().contains("v1"));
        // v2 asks again and stays a viewer: the owner hears of it again, so
        // it sends its state even though the number did not change.
        let (claims, counts) = inner.claim("v2", &["c1".into()], &always_alive);
        assert!(!claims[0].mine);
        assert_eq!(claims[0].owner, "v1");
        assert_eq!(counts, vec![("v1".to_string(), "c1".to_string(), 1)]);
    }

    #[test]
    fn chat_owner_release_by_owner_clears_last_and_reports_viewers() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        inner.publish("main", "c1", json!({})).unwrap();
        inner.claim("v1", &["c1".into()], &always_alive);
        let emit = inner.release("main", &["c1".into()]);
        assert!(inner.last.get("c1").is_none());
        assert_eq!(emit.viewer_null[0].1, vec!["v1".to_string()]);
    }

    #[test]
    fn chat_owner_release_by_viewer_reports_owner_and_count() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        inner.claim("v1", &["c1".into()], &always_alive);
        inner.claim("v2", &["c1".into()], &always_alive);
        let emit = inner.release("v1", &["c1".into()]);
        assert_eq!(emit.owner_counts[0], ("main".into(), "c1".into(), 1));
    }

    #[test]
    fn chat_owner_publish_refused_for_non_owner() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        assert_eq!(
            inner.publish("other", "c1", json!({})).unwrap_err(),
            "This window does not own that chat."
        );
    }

    #[test]
    fn chat_owner_enqueue_refuses_owner_and_unowned() {
        let mut inner = Inner::default();
        assert_eq!(
            inner
                .enqueue("main", "c1", json!({}), None)
                .unwrap_err(),
            "No window runs this chat."
        );
        inner.claim("main", &["c1".into()], &always_alive);
        assert_eq!(
            inner
                .enqueue("main", "c1", json!({}), None)
                .unwrap_err(),
            "This window owns that chat."
        );
    }

    #[test]
    fn chat_owner_take_once_per_addressee() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        inner.enqueue("v1", "c1", json!({"a": 1}), None).unwrap();
        inner.enqueue("v2", "c1", json!({"a": 2}), None).unwrap();
        let first = inner.take("main");
        assert_eq!(first.len(), 2);
        let second = inner.take("main");
        assert!(second.is_empty());
        assert!(inner.take("other").is_empty());
    }

    #[test]
    fn chat_owner_reply_only_from_addressee() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        let (tx, rx) = mpsc::channel();
        let (_, id) = inner
            .enqueue("v1", "c1", json!({}), Some(tx))
            .unwrap();
        inner.take("main");
        assert!(!inner.reply("v1", id, Ok(json!({"ok": true}))));
        assert!(inner.reply("main", id, Ok(json!({"ok": true}))));
        assert_eq!(rx.recv().unwrap().unwrap(), json!({"ok": true}));
    }

    #[test]
    fn chat_owner_window_closed_frees_owned_fails_incoming_keeps_outgoing() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        inner.publish("main", "c1", json!({})).unwrap();
        inner.claim("v1", &["c1".into()], &always_alive);
        let (tx_in, rx_in) = mpsc::channel();
        let (tx_out, rx_out) = mpsc::channel();
        inner
            .enqueue("v1", "c1", json!({}), Some(tx_in))
            .unwrap();
        inner.claim("other", &["c2".into()], &always_alive);
        inner.claim("main", &["c2".into()], &always_alive);
        inner
            .enqueue("main", "c2", json!({}), Some(tx_out))
            .unwrap();
        let closed = inner.window_closed("main");
        assert!(inner.owners.get("c1").is_none());
        assert!(inner.last.get("c1").is_none());
        assert!(!closed.viewer_null.is_empty());
        assert_eq!(
            rx_in.recv().unwrap().unwrap_err(),
            CLOSED_FAIL
        );
        // What the closed window asked for is still done; nobody hears back.
        assert!(rx_out.try_recv().is_err());
        let left = inner.take("other");
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].chat_id, "c2");
        assert!(inner.reply("other", left[0].id, Ok(json!(true))));
        assert!(inner.pending.is_empty());
    }

    #[test]
    fn chat_owner_state_is_anothers_while_another_window_runs_the_chat() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        assert!(!inner.state_is_anothers("main", "c1", &always_alive));
        assert!(inner.state_is_anothers("v1", "c1", &always_alive));
    }

    #[test]
    fn chat_owner_state_is_anothers_after_another_window_ran_the_chat() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        inner.release("main", &["c1".into()]);
        // Nobody ran it since: a write this window still had waiting lands.
        assert!(!inner.state_is_anothers("main", "c1", &always_alive));
        inner.claim("v1", &["c1".into()], &always_alive);
        inner.release("v1", &["c1".into()]);
        assert!(inner.state_is_anothers("main", "c1", &always_alive));
        assert!(!inner.state_is_anothers("v1", "c1", &always_alive));
        // Running it again makes it this window's.
        inner.claim("main", &["c1".into()], &always_alive);
        assert!(!inner.state_is_anothers("main", "c1", &always_alive));
    }

    #[test]
    fn chat_owner_state_is_not_anothers_for_a_chat_nobody_ran() {
        let inner = Inner::default();
        assert!(!inner.state_is_anothers("main", "draft:new", &always_alive));
    }

    #[test]
    fn chat_owner_page_restart_keeps_claimed_frees_the_rest() {
        let mut inner = Inner::default();
        inner.claim("main", &["kept".into(), "gone".into()], &always_alive);
        inner.claim("v1", &["kept".into(), "gone".into()], &always_alive);
        inner.claim("other", &["theirs".into()], &always_alive);
        inner.claim("main", &["theirs".into()], &always_alive);
        let (tx, rx) = mpsc::channel();
        inner.enqueue("v1", "kept", json!({}), Some(tx)).unwrap();
        inner.take("main");
        let left = inner.page_restarted("main", &["kept".into()]);
        assert_eq!(inner.owners.get("kept").map(String::as_str), Some("main"));
        assert!(inner.owners.get("gone").is_none());
        assert_eq!(left.viewer_null.len(), 1);
        assert_eq!(left.viewer_null[0].0, "gone");
        // What the old page had picked up is lost with it.
        assert_eq!(rx.recv().unwrap().unwrap_err(), CLOSED_FAIL);
        assert!(!inner.viewers.get("theirs").unwrap().contains("main"));
    }

    #[test]
    fn an_answer_given_as_the_wait_ran_out_is_the_answer() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        inner.claim("v1", &["c1".into()], &always_alive);
        let (tx, rx) = mpsc::channel();
        let (_, id) = inner.enqueue("v1", "c1", json!({}), Some(tx)).unwrap();
        inner.take("main");
        assert!(inner.reply("main", id, Ok(json!(true))));
        assert_eq!(timed_out(&mut inner, id, &rx), Ok(json!(true)));
        // With no answer in, it is as before.
        let (tx, rx) = mpsc::channel();
        let (_, waiting) = inner.enqueue("v1", "c1", json!({}), Some(tx)).unwrap();
        assert!(timed_out(&mut inner, waiting, &rx)
            .unwrap_err()
            .contains("did not answer"));
        let (tx, rx) = mpsc::channel();
        let (_, picked) = inner.enqueue("v1", "c1", json!({}), Some(tx)).unwrap();
        inner.take("main");
        assert_eq!(timed_out(&mut inner, picked, &rx).unwrap_err(), STILL_WORKING);
    }

    #[test]
    fn a_chat_written_by_a_window_that_does_not_run_it_reads_as_moved() {
        let mut inner = Inner::default();
        let ids = ["c1".to_string()];
        inner.claim("main", &ids, &always_alive);
        // Its own saves change nothing, and another window's are refused.
        assert!(inner.begin_write("main", "c1", &always_alive));
        assert!(!inner.begin_write("v1", "c1", &always_alive));
        inner.release("main", &ids);
        assert!(inner.begin_write("main", "c1", &always_alive));
        let (claims, _) = inner.claim("main", &ids, &always_alive);
        assert!(!claims[0].moved);
        inner.release("main", &ids);
        // Another window renames or deletes it from its list of chats.
        assert!(inner.begin_write("v1", "c1", &always_alive));
        assert!(inner.state_is_anothers("main", "c1", &always_alive));
        let (claims, _) = inner.claim("main", &ids, &always_alive);
        assert!(claims[0].mine && claims[0].moved);
        // The window that runs it now is not made the one that ran it
        // before by a write that was let through just ahead of its claim.
        assert!(!inner.begin_write("v1", "c1", &always_alive));
        inner.release("main", &ids);
        let (claims, _) = inner.claim("v1", &ids, &always_alive);
        assert!(claims[0].moved, "the first window ran it since");
        // A window that is gone does not hold a chat back.
        assert!(inner.begin_write("main", "c1", &|l| l != "v1"));
    }

    #[test]
    fn chat_owner_expire_says_whether_the_owner_had_it() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        inner.claim("v1", &["c1".into()], &always_alive);
        let (_, waiting) = inner.enqueue("v1", "c1", json!({}), None).unwrap();
        assert!(!inner.expire(waiting));
        let (_, picked) = inner.enqueue("v1", "c1", json!({}), None).unwrap();
        inner.take("main");
        assert!(inner.expire(picked));
        assert!(inner.pending.is_empty());
    }

    #[test]
    fn chat_owner_watched_only_owned_with_viewers() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        inner.claim("main", &["c2".into()], &always_alive);
        inner.claim("v1", &["c1".into()], &always_alive);
        let map = inner.watched("main");
        assert_eq!(map.len(), 1);
        assert_eq!(map.get("c1"), Some(&1));
    }

    #[test]
    fn chat_owner_release_fails_pending_to_released_owner() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        let (tx, rx) = mpsc::channel();
        inner.enqueue("v1", "c1", json!({}), Some(tx)).unwrap();
        inner.release("main", &["c1".into()]);
        assert_eq!(
            rx.recv().unwrap().unwrap_err(),
            RELEASED_FAIL
        );
    }

    #[test]
    fn chat_owner_runs_elsewhere_true_for_other_alive_owner() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        assert!(inner.runs_elsewhere("other", "c1", &always_alive));
    }

    #[test]
    fn chat_owner_runs_elsewhere_false_for_same_label() {
        let mut inner = Inner::default();
        inner.claim("main", &["c1".into()], &always_alive);
        assert!(!inner.runs_elsewhere("main", "c1", &always_alive));
    }

    #[test]
    fn chat_owner_runs_elsewhere_false_without_owner() {
        let inner = Inner::default();
        assert!(!inner.runs_elsewhere("main", "c1", &always_alive));
    }

    #[test]
    fn chat_owner_runs_elsewhere_false_for_dead_owner() {
        let mut inner = Inner::default();
        inner.owners.insert("c1".into(), "gone".into());
        assert!(!inner.runs_elsewhere("main", "c1", &never_alive));
    }

    #[test]
    fn chat_owner_owned_elsewhere_lists_only_other_alive_windows() {
        let mut inner = Inner::default();
        inner.owners.insert("c1".into(), "main".into());
        inner.owners.insert("c2".into(), "other".into());
        inner.owners.insert("c3".into(), "gone".into());
        let owned = inner.owned_elsewhere("main", &|label| label == "main" || label == "other");
        assert_eq!(owned, std::collections::HashSet::from(["c2".to_string()]));
    }
}