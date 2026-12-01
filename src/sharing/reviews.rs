//! Launch reviews are remembered consent, never a claim that file contents are unchanged.
//! All records live only for this application process; shared-file checks remain fresh.
use crate::core::{id, string, Core};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, fs, path::PathBuf, sync::Arc, time::{Duration, Instant}};

const LIMIT: usize = 64;
const TICKET_LIFETIME: Duration = Duration::from_secs(10 * 60);
const CHANGED: &str = "Çalışma alanı değişti; dosya taramasını yeniden aç.";

#[derive(Clone, Debug)]
struct Binding {
    root: PathBuf, identity: Option<(u64, u128)>, lifecycle: String,
    // Holding the root prevents native directory ID reuse while consent is alive.
    _directory: Option<Arc<fs::File>>,
}
impl PartialEq for Binding {
    fn eq(&self, other: &Self) -> bool {
        self.root == other.root && self.identity == other.identity && self.lifecycle == other.lifecycle
    }
}
impl Eq for Binding {}

use crate::core::filesystem_identity as directory_identity;

fn binding(session: &Value) -> Result<Binding> {
    let root = dunce::canonicalize(string(session, "directory")?)?;
    if !root.is_dir() { bail!(CHANGED); }
    let lifecycle = serde_json::to_string(&json!([
        session["directory"], session["provider"], session["accountId"], session["login"],
        session["workspaceKind"], session["archived"], session["archivedFromDirectory"],
        session["workspaceCleanupPending"], session["workspaceFilesRemoved"]
    ]))?;
    let identity = directory_identity(&root);
    Ok(Binding { identity: identity.as_ref().map(|v| v.0),
        _directory: identity.map(|v| v.1), root, lifecycle })
}

struct Review {
    binding: Binding,
    remembered: bool,
    ticket: String,
    issued: Instant,
    complete: bool,
    preference: Option<bool>,
}

#[derive(Default)]
pub(crate) struct Reviews {
    entries: HashMap<String, Review>,
    // Keep explicit opt-outs when an old pinned directory handle is evicted.
    opt_outs: HashSet<String>,
    conservative: bool,
}
impl Reviews {
    pub(crate) fn invalidate(&mut self, sid: &str) { self.entries.remove(sid); self.opt_outs.remove(sid); }
    pub(crate) fn cancel(&mut self, sid: &str, ticket: &str) {
        if let Some(entry) = self.entries.get_mut(sid).filter(|entry| entry.ticket == ticket) {
            entry.remembered = false;
            entry.complete = false;
            entry.ticket = id();
        }
    }
    pub(crate) fn clear(&mut self) { self.entries.clear(); self.opt_outs.clear(); self.conservative = false; }

    fn begin(&mut self, sid: &str, binding: Binding, force: bool) -> (String, bool) {
        let preference = if self.conservative || self.opt_outs.contains(sid) { Some(false) }
            else { self.entries.get(sid).filter(|entry| entry.binding == binding).and_then(|entry| entry.preference) };
        let remembered = !force && preference != Some(false) && self.entries.get(sid)
            .is_some_and(|entry| entry.remembered && binding.identity.is_some() && entry.binding == binding);
        // Cancel/failure of a fresh review must never revive the old remembered choice.
        self.entries.remove(sid);
        if self.entries.len() >= LIMIT {
            let victim = self.entries.iter().min_by_key(|(_, entry)| (entry.complete, entry.issued))
                .map(|(sid, _)| sid.clone());
            if let Some(victim) = victim { self.entries.remove(&victim); }
        }
        let ticket = id();
        self.entries.insert(sid.to_owned(), Review { binding, remembered,
            ticket: ticket.clone(), issued: Instant::now(), complete: remembered, preference });
        (ticket, remembered)
    }

    fn finish(&mut self, sid: &str, ticket: &str, current: &Binding) -> Result<()> {
        let entry = self.entries.get_mut(sid).context(CHANGED)?;
        if entry.ticket != ticket || entry.binding != *current || entry.issued.elapsed() > TICKET_LIFETIME {
            bail!(CHANGED);
        }
        entry.complete = true;
        Ok(())
    }

    fn remember(&mut self, sid: &str, ticket: &str, remember: bool) {
        let remember = remember && !self.conservative;
        if let Some(entry) = self.entries.get_mut(sid).filter(|entry| entry.ticket == ticket && !entry.complete) {
            if remember { self.opt_outs.remove(sid); }
            else if self.opt_outs.len() < 4096 { self.opt_outs.insert(sid.to_owned()); }
            else { self.conservative = true; self.opt_outs.clear(); }
            entry.preference = Some(remember);
            entry.remembered = remember && entry.binding.identity.is_some();
        }
    }

    fn validate(&self, sid: &str, ticket: &str, current: &Binding) -> Result<()> {
        let entry = self.entries.get(sid).context(CHANGED)?;
        if !entry.complete || entry.ticket != ticket || entry.binding != *current
            || entry.issued.elapsed() > TICKET_LIFETIME { bail!(CHANGED); }
        Ok(())
    }
    fn accept(&mut self, sid: &str, ticket: &str, current: &Binding, _remember: bool) -> Result<()> {
        self.validate(sid, ticket, current)?;
        let entry = self.entries.get_mut(sid).context(CHANGED)?;
        entry.remembered = false;
        entry.complete = false;
        Ok(())
    }

}

pub(crate) fn prepare(core: &Core, sid: &str, force: bool) -> Result<Value> {
    if force {
        if let Some(entry) = core.sharing_reviews.lock().unwrap().entries.get_mut(sid) {
            entry.remembered = false;
            entry.complete = false;
            entry.ticket = id();
        }
    }
    let initial = binding(&core.session(sid)?)?;
    let (ticket, remembered) = core.sharing_reviews.lock().unwrap().begin(sid, initial.clone(), force);
    let mut result = if remembered { json!({"files":null, "truncated":null}) }
        else { serde_json::to_value(super::warnings(&initial.root)?)? };
    let current = binding(&core.session(sid)?)?;
    core.sharing_reviews.lock().unwrap().finish(sid, &ticket, &current)?;
    result["reviewTicket"] = json!(ticket);
    result["remembered"] = json!(remembered);
    let reviews = core.sharing_reviews.lock().unwrap();
    let remember_default = reviews.entries.get(sid).and_then(|entry| entry.preference).unwrap_or(true);
    result["rememberAvailable"] = json!(current.identity.is_some() && !reviews.conservative);
    result["rememberDefault"] = json!(remember_default);
    Ok(result)
}

pub(crate) fn validate(core: &Core, session: &Value, ticket: &str) -> Result<()> {
    let current = binding(session)?;
    core.sharing_reviews.lock().unwrap().validate(string(session, "id")?, ticket, &current)
}

// Called only while terminal::start owns the application operation reservation.
pub(crate) fn accept(core: &Core, session: &Value, ticket: &str, remember: bool) -> Result<()> {
    let current = binding(session)?;
    core.sharing_reviews.lock().unwrap().accept(string(session, "id")?, ticket, &current, remember)
}

pub(crate) fn remember(core: &Core, sid: &str, ticket: &str, remember: bool) {
    core.sharing_reviews.lock().unwrap().remember(sid, ticket, remember);
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample(identity: u64) -> Binding { Binding { root: PathBuf::from("synthetic"),
        identity: Some((1, identity as u128)), _directory: None, lifecycle: String::new() } }
    #[test]
    fn review_is_bounded_one_use_and_bound_to_directory_instance() {
        let mut reviews = Reviews::default();
        let first = sample(1);
        let (ticket, skipped) = reviews.begin("session", first.clone(), false);
        assert!(!skipped);
        assert!(reviews.accept("session", &ticket, &first, true).is_err());
        reviews.finish("session", &ticket, &first).unwrap();
        assert!(reviews.accept("session", &ticket, &sample(2), true).is_err());
        reviews.accept("session", &ticket, &first, true).unwrap();
        reviews.remember("session", &ticket, true);
        assert!(reviews.accept("session", &ticket, &first, true).is_err());
        assert!(reviews.begin("session", first.clone(), false).1);
        assert!(!reviews.begin("session", sample(2), false).1);
        for i in 0..LIMIT * 2 { reviews.begin(&i.to_string(), first.clone(), false); }
        assert!(reviews.entries.len() <= LIMIT);
    }
    #[test]
    fn cancelled_forced_failed_expired_and_invalidated_reviews_never_reuse_consent() {
        let mut reviews = Reviews::default();
        let binding = sample(1);
        let (old, _) = reviews.begin("session", binding.clone(), false);
        reviews.finish("session", &old, &binding).unwrap();
        reviews.accept("session", &old, &binding, true).unwrap();
        reviews.remember("session", &old, true);
        let (fresh, skipped) = reviews.begin("session", binding.clone(), true);
        assert!(!skipped);
        assert!(reviews.finish("session", &old, &binding).is_err());
        assert!(!reviews.begin("session", binding.clone(), false).1);
        assert!(reviews.accept("session", &fresh, &binding, true).is_err());
        let (ticket, _) = reviews.begin("session", binding.clone(), false);
        reviews.entries.get_mut("session").unwrap().issued = Instant::now() - TICKET_LIFETIME;
        assert!(reviews.finish("session", &ticket, &binding).is_err());
        reviews.invalidate("session");
        assert!(reviews.finish("session", &ticket, &binding).is_err());
        reviews.clear();
        assert!(reviews.entries.is_empty());
    }
    #[test]
    fn opting_out_survives_clean_scans_and_unavailable_ids_disable_only_reuse() {
        let mut reviews = Reviews::default();
        let binding = sample(1);
        let (ticket, _) = reviews.begin("session", binding.clone(), false);
        reviews.finish("session", &ticket, &binding).unwrap();
        reviews.accept("session", &ticket, &binding, false).unwrap();
        reviews.remember("session", &ticket, false);
        assert!(!reviews.begin("session", binding.clone(), false).1);
        assert_eq!(reviews.entries["session"].preference, Some(false));
        let cancelled = reviews.entries["session"].ticket.clone();
        reviews.cancel("session", &cancelled);
        assert!(!reviews.begin("session", binding.clone(), false).1);
        assert_eq!(reviews.entries["session"].preference, Some(false));
        let unsupported = Binding { identity: None, ..binding };
        let (ticket, _) = reviews.begin("network", unsupported.clone(), false);
        reviews.finish("network", &ticket, &unsupported).unwrap();
        reviews.accept("network", &ticket, &unsupported, true).unwrap();
        reviews.remember("network", &ticket, true);
        assert!(!reviews.begin("network", unsupported, false).1);
    }
    #[test]
    fn handle_eviction_never_reenables_scan_skipping_after_opt_out() {
        let mut reviews = Reviews::default();
        let binding = sample(1);
        let (ticket, _) = reviews.begin("opt-out", binding.clone(), false);
        reviews.finish("opt-out", &ticket, &binding).unwrap();
        reviews.accept("opt-out", &ticket, &binding, false).unwrap();
        reviews.remember("opt-out", &ticket, false);
        for i in 0..LIMIT + 1 { reviews.begin(&i.to_string(), binding.clone(), false); }
        assert!(!reviews.entries.contains_key("opt-out"));
        assert!(!reviews.begin("opt-out", binding, false).1);
        assert_eq!(reviews.entries["opt-out"].preference, Some(false));
    }
    #[test]
    fn native_directory_identity_changes_when_same_path_is_replaced() {
        let base = std::env::temp_dir().join(id());
        let root = base.join("project");
        fs::create_dir_all(&root).unwrap();
        let before = directory_identity(&root).unwrap();
        fs::rename(&root, base.join("old")).unwrap();
        fs::create_dir(&root).unwrap();
        assert_ne!(before.0, directory_identity(&root).unwrap().0);
        drop(before);
        fs::remove_dir_all(base).unwrap();
    }
}
