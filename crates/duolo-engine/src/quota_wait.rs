//! Agents that ran out of usage with no account to go on with wait until usage is back, then go on by themselves;
//! a start after switching accounts that failed is tried once more, then left for the user
//! (docs/design/task-accounts.md). Both count as waiting for the user while they last.
//!
//! The engine only keeps what waits. When usage is back is read by the host from the accounts' usage, outside the
//! engine's lock (`duolo_host::quota_wait`).

use std::collections::HashMap;
use std::time::{Duration, Instant};

use anyhow::Result;
use duolo_agent::Account;
use duolo_core::text::now_secs;
use duolo_core::{t, AgentKey, AgentKind, EventKind, TaskId, UserError};

use crate::accounts::account_token;
use crate::engine::Engine;

/// How long after a failed start it is tried again.
const RETRY_AFTER: Duration = Duration::from_secs(5);
/// Going on after a wait and running out again within this long makes the next wait longer.
const TRIES_FOR: Duration = Duration::from_secs(30 * 60);

#[derive(Debug, Default)]
pub(crate) struct Waits {
    waiting: HashMap<AgentKey, QuotaWait>,
    /// Starts after switching accounts that failed once, to try again.
    retry: HashMap<AgentKey, Retry>,
    /// Starts that failed twice: the `account_switched` event that says so.
    failed: HashMap<AgentKey, u64>,
    /// Times in a row an agent went on after a wait and ran out again, and when it last went on.
    tries: HashMap<AgentKey, (u32, Instant)>,
}

impl Waits {
    /// Replace the unassigned sequence once a contended log has caught up. A cancelled wait stays cancelled.
    pub(crate) fn recorded(&mut self, event: &duolo_core::TaskEvent) {
        let task = event.task;
        match event.kind {
            EventKind::NoAccountLeft { agent, .. } => {
                if let Some(wait) = self.waiting.get_mut(&AgentKey { task, agent }) {
                    wait.seq = event.seq;
                }
            }
            EventKind::AccountSwitched { agent, resumed: false, .. } => {
                if let Some(seq) = self.failed.get_mut(&AgentKey { task, agent }) {
                    *seq = event.seq;
                }
            }
            _ => {}
        }
    }

    /// It started: whatever it waited for is over.
    pub(crate) fn started(&mut self, key: AgentKey) {
        self.waiting.remove(&key);
        self.retry.remove(&key);
        self.failed.remove(&key);
    }

    pub(crate) fn waiting_for_usage(&self, key: AgentKey) -> bool {
        self.waiting.contains_key(&key)
    }

    /// It waits for usage, or for its start to be tried again.
    pub(crate) fn busy(&self, key: AgentKey) -> bool {
        self.waiting.contains_key(&key) || self.retry.contains_key(&key)
    }

    pub(crate) fn retry_later(&mut self, key: AgentKey, from: &str, went: Went, to: Option<Account>) {
        self.retry.insert(key, Retry { at: Instant::now(), from: from.to_string(), went, to });
    }

    /// What `key` waits for is usage of `model` only.
    pub(crate) fn of_model(&mut self, key: AgentKey, model: &str) {
        if let Some(wait) = self.waiting.get_mut(&key) {
            wait.model = model.to_string();
        }
    }

    /// An account is gone: what waits for it alone goes on with the one it uses now at the next check, and a start
    /// with it isn't tried again. Those that may switch are updated by [`Engine::refresh_waiting_accounts`].
    pub(crate) fn account_removed(&mut self, kind: &AgentKind, id: &str) {
        for wait in self.waiting.values_mut().filter(|w| w.kind == *kind && !w.any) {
            wait.accounts.retain(|a| a.id() != id);
            wait.now |= wait.accounts.is_empty();
        }
        // The default account's id is the same for every agent, and it can still be started with.
        if !id.is_empty() {
            self.retry.values_mut().for_each(|retry| {
                retry.to.take_if(|to| to.id() == id);
            });
        }
    }

    fn forget_task(&mut self, task: TaskId) {
        self.waiting.retain(|k, _| k.task != task);
        self.retry.retain(|k, _| k.task != task);
        self.failed.retain(|k, _| k.task != task);
        self.tries.retain(|k, _| k.task != task);
    }
}

/// The session an agent goes on in with another account.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Went {
    /// The same one.
    On,
    /// A new one, its context being large ([`EventKind::FreshSession`]).
    Fresh,
    /// A new one: the account can't open the other's ([`Engine::leaves_session`]).
    Apart,
}

impl Went {
    pub(crate) fn leaving(left: bool) -> Self {
        if left {
            Self::Apart
        } else {
            Self::On
        }
    }
}

/// A start after switching accounts that failed once: since when, the account that ran out, the session it goes on in,
/// and the account it was starting with (tried again with the same one, not what is chosen now).
#[derive(Debug, Clone)]
pub(crate) struct Retry {
    at: Instant,
    from: String,
    went: Went,
    to: Option<Account>,
}

/// An agent waiting for usage to come back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuotaWait {
    pub key: AgentKey,
    pub kind: AgentKind,
    /// The `no_account_left` event it started with.
    pub seq: u64,
    /// When it started (Unix seconds).
    pub since: u64,
    /// When usage is back (Unix seconds), as far as the host read it.
    pub until: Option<u64>,
    /// The account that ran out. If every account is paused, only this one may resume.
    pub used: String,
    /// The accounts it may go on with: every account when switching automatically, otherwise the one it used.
    pub accounts: Vec<Account>,
    /// `accounts` are all it may switch to, not one it is held to.
    pub any: bool,
    /// The model its turn ran on, when the agent said: other models' usage doesn't matter. Empty when not told.
    pub model: String,
    /// Times in a row it went on after waiting and ran out again: each makes the next wait longer.
    pub tries: u32,
    /// The user chose another account meanwhile: go on with it at the next check.
    pub now: bool,
}

impl Engine {
    /// Wait in the user's order. With no other eligible account, only resume the one already in use.
    pub(crate) fn accounts_to_wait_for(&self, kind: &AgentKind, used: &str) -> Vec<Account> {
        let all = self.ordered_accounts(kind).unwrap_or_default();
        let enabled = |a: &Account| !self.account_note(kind, &a.id()).paused;
        let any = all.iter().any(enabled);
        all.into_iter().filter(|a| if any { enabled(a) } else { a.id() == used }).collect()
    }

    /// Update every automatic wait together. A pinned task or a manual choice keeps its account.
    pub(crate) fn refresh_waiting_accounts(&mut self, kind: &AgentKind) {
        let automatic = |w: &QuotaWait| w.kind == *kind && w.any && !w.now;
        if !self.accounts.waits.waiting.values().any(automatic) {
            return;
        }
        let all = self.ordered_accounts(kind).unwrap_or_default();
        self.waiting_accounts_are(kind, &all);
    }

    /// The accounts of `kind` are `all` now, in the user's order.
    pub(crate) fn waiting_accounts_are(&mut self, kind: &AgentKind, all: &[Account]) {
        let automatic = |w: &QuotaWait| w.kind == *kind && w.any && !w.now;
        let on: Vec<_> = all.iter().filter(|a| !self.account_note(kind, &a.id()).paused).cloned().collect();
        for wait in self.accounts.waits.waiting.values_mut().filter(|w| automatic(w)) {
            let next =
                if on.is_empty() { all.iter().filter(|a| a.id() == wait.used).cloned().collect() } else { on.clone() };
            if wait.accounts != next {
                wait.accounts = next;
                wait.until = None;
            }
        }
    }

    /// The event sequence identifies the wait, but its candidates can change while the host reads usage.
    pub fn quota_wait_current(&self, read: &QuotaWait) -> bool {
        self.accounts.waits.waiting.get(&read.key) == Some(read)
    }

    /// Account `used` ran out and no account can go on: wait for usage to come back, said in the task
    /// ([`EventKind::NoAccountLeft`]). `only`: the account chosen for the task, the one it may go on with. `back`: when
    /// `used` is back (Unix seconds), when that was just read.
    pub(crate) fn wait_for_quota(
        &mut self,
        key: AgentKey,
        kind: &AgentKind,
        used: &str,
        only: Option<Account>,
        back: Option<u64>,
    ) {
        let any = only.is_none() && self.auto_switch_account() == Some(true);
        let accounts: Vec<Account> = match only {
            Some(account) => vec![account],
            None if any => self.accounts_to_wait_for(kind, used),
            None => self.accounts_of(kind).unwrap_or_default().into_iter().filter(|a| a.id() == used).collect(),
        };
        let until = |a: &Account| back.filter(|_| a.id() == used).or_else(|| self.exhausted_until(kind, &a.id()));
        let until = accounts.iter().filter_map(until).min();
        let event = EventKind::NoAccountLeft { agent: key.agent, resets_at: until.map(|s| s * 1000) };
        let seq = self.record(key.task, event).unwrap_or_default();
        let tries = match self.accounts.waits.tries.get(&key) {
            Some(&(tries, at)) if at.elapsed() < TRIES_FOR => tries,
            _ => 0,
        };
        let wait = QuotaWait {
            key,
            kind: kind.clone(),
            seq,
            since: now_secs(),
            used: used.into(),
            until,
            accounts,
            any,
            model: String::new(),
            tries,
            now: false,
        };
        self.accounts.waits.waiting.insert(key, wait);
    }

    /// What waits for usage to come back, for the host to check against the accounts' usage.
    pub fn quota_waits(&self) -> Vec<QuotaWait> {
        self.accounts.waits.waiting.values().cloned().collect()
    }

    /// When the waiting agent's accounts are back (Unix seconds), as the host read it for the wait that started with
    /// event `seq`: one that started since (it went on and ran out again meanwhile) isn't changed.
    pub fn set_quota_until(&mut self, key: AgentKey, seq: u64, until: Option<u64>) {
        if let Some(wait) = self.accounts.waits.waiting.get_mut(&key).filter(|w| w.seq == seq) {
            wait.until = until;
        }
    }

    /// The user chose an account of `kind`: what waits goes on with it, except tasks with their own account.
    pub(crate) fn wake_quota_waits(&mut self, kind: &AgentKind) {
        let keys: Vec<AgentKey> = self
            .accounts
            .waits
            .waiting
            .values()
            .filter(|w| w.kind == *kind && self.task_account(w.key).is_none())
            .map(|w| w.key)
            .collect();
        for key in keys {
            self.wake_quota_wait(key);
        }
    }

    /// What `key` waits for goes on at the next check, with the account it uses then.
    pub(crate) fn wake_quota_wait(&mut self, key: AgentKey) {
        if let Some(wait) = self.accounts.waits.waiting.get_mut(&key) {
            wait.now = true;
        }
    }

    /// Usage is back: the waiting agent goes on, with `account` when given (one of [`QuotaWait::accounts`]),
    /// otherwise the one it uses now. An account the user chose meanwhile (the task's own, or one that woke it:
    /// [`QuotaWait::now`]) wins over what was read for the wait, however long ago the read started.
    /// Only the wait that started with event `seq`: what was read for it says nothing about one that started since.
    pub fn end_quota_wait(&mut self, key: AgentKey, seq: u64, account: Option<Account>) {
        let Some(wait) = self.accounts.waits.waiting.get(&key).filter(|w| w.seq == seq) else { return };
        if !wait.now && self.task_account(key).is_none() {
            // A timeout without a reading must respect the same candidates as a successful refresh.
            let target = match account {
                Some(a) if wait.accounts.contains(&a) => a,
                Some(_) => return,
                None => {
                    let chosen = self.chosen_account_id(&wait.kind);
                    let Some(a) = wait.accounts.iter().find(|a| a.id() == chosen).or(wait.accounts.first()) else {
                        return;
                    };
                    a.clone()
                }
            };
            self.accounts.restart_account = Some((key.task, target));
        }
        let wait = self.accounts.waits.waiting.remove(&key).unwrap();
        self.accounts.waits.tries.insert(key, (wait.tries + 1, Instant::now()));
        let from = self.accounts.used.get(&key).map(Account::id).unwrap_or_default();
        self.restart_after_limit(key, &from);
        self.accounts.restart_account = None;
    }

    /// Starts after switching accounts that failed: tried once more after [`RETRY_AFTER`]; failing again is said in
    /// the task and waits for the user ([`Engine::restart_failed`]). Starting an agent is quick: called with each
    /// snapshot.
    pub fn retry_restarts(&mut self) {
        let due: Vec<AgentKey> = self
            .accounts
            .waits
            .retry
            .iter()
            .filter(|(_, r)| r.at.elapsed() >= RETRY_AFTER)
            .map(|(key, _)| *key)
            .collect();
        for key in due {
            let Some(Retry { from, went, to: target, .. }) = self.accounts.waits.retry.remove(&key) else { continue };
            if self.state.task(key.task).and_then(|t| t.agent(key.agent)).is_none() {
                continue;
            }
            // The account the first start was for, even when it isn't the one chosen.
            self.accounts.restart_account = target.map(|a| (key.task, a));
            let to = self.account_to_use(key).map(|a| a.id()).unwrap_or_default();
            let resumed = self.spawn(key, false).is_ok();
            self.accounts.restart_account = None;
            // A new session is told what to do by its handoff; the same one is told to go on.
            if resumed && went == Went::On {
                self.queue_message(key, continue_message(&from, &to, true));
            }
            self.switched(key, &from, &to, went, resumed);
        }
    }

    /// Says in the task that agent `key` went on with account `to` after `from` ran out; one that couldn't start
    /// then waits for the user.
    pub(crate) fn switched(&mut self, key: AgentKey, from: &str, to: &str, went: Went, resumed: bool) {
        let event = EventKind::AccountSwitched {
            agent: key.agent,
            from: account_token(from),
            to: account_token(to),
            fresh: went == Went::Fresh,
            apart: went == Went::Apart,
            resumed,
        };
        let seq = self.record(key.task, event);
        if !resumed {
            self.accounts.waits.failed.insert(key, seq.unwrap_or_default());
        }
    }

    /// The user's "Try now" / "Try again": the task's agent that waits for usage or failed to start goes on now, with
    /// the account it uses now. Nothing waiting any more (it went on by itself meanwhile) is `TaskChanged`: what the
    /// user saw is gone, and the agent that went on isn't stopped. A start that fails is the user's error to see.
    pub fn restart_agent(&mut self, task: TaskId) -> Result<()> {
        let waits = &self.accounts.waits;
        let waiting = waits.waiting.keys().chain(waits.failed.keys()).find(|k| k.task == task).copied();
        self.restart_now(waiting.ok_or(UserError::TaskChanged)?)
    }

    /// Stops `key` and starts it again with the account it uses now, told to go on. When the start fails, what it
    /// waited for is kept: the button, and going on by itself. Neither waiting nor failed to start: the user switched
    /// accounts with enough usage left.
    pub(crate) fn restart_now(&mut self, key: AgentKey) -> Result<()> {
        let from = self.accounts.used.get(&key).map(Account::id).unwrap_or_default();
        let wait = self.accounts.waits.waiting.remove(&key);
        let failed = self.accounts.waits.failed.remove(&key);
        // Told what to do by a handoff then.
        let left = self.leaves_session(key);
        let limit = wait.is_some() || failed.is_some();
        self.preserve_unsent(key);
        self.stop_agent(key);
        let to = self.account_to_use(key).map(|a| a.id()).unwrap_or_default();
        if let Err(err) = self.spawn(key, false) {
            let waits = &mut self.accounts.waits;
            waits.waiting.extend(wait.map(|w| (key, w)));
            waits.failed.extend(failed.map(|seq| (key, seq)));
            return Err(err);
        }
        self.accounts.waits.tries.remove(&key);
        if !left {
            self.queue_message(key, continue_message(&from, &to, limit));
        }
        // Said in the task only after a usage limit: the event says the old account ran out, and a switch the user
        // chose is theirs to know.
        if limit && to != from {
            self.switched(key, &from, &to, Went::leaving(left), true);
        }
        Ok(())
    }

    /// The user spoke to the agent: it no longer waits on its own.
    pub(crate) fn user_took_over(&mut self, key: AgentKey) {
        self.accounts.checks.remove(&key);
        self.accounts.waits.started(key);
        self.accounts.waits.tries.remove(&key);
    }

    /// It ran out of usage, tried again by itself and goes on: starting it again would cut that short.
    pub(crate) fn goes_on_itself(&mut self, key: AgentKey) {
        let Some(wait) = self.accounts.waits.waiting.remove(&key) else { return };
        let used = self.accounts.used.get(&key).map(Account::id).unwrap_or_default();
        self.not_exhausted(&wait.kind, &used);
    }

    /// The task's agent waiting for usage.
    pub fn quota_wait(&self, task: TaskId) -> Option<&QuotaWait> {
        self.accounts.waits.waiting.values().find(|w| w.key.task == task)
    }

    /// A usage-limit reset was spent on account `id` of `kind`: what waits for it goes on with it now. Except what the
    /// user already woke with another account ([`QuotaWait::now`]): it goes on with that one at the next check.
    pub(crate) fn reset_quota_waits(&mut self, kind: &AgentKind, id: &str) {
        let due: Vec<(AgentKey, u64, Account)> = self
            .accounts
            .waits
            .waiting
            .values()
            .filter(|w| w.kind == *kind && !w.now)
            .filter_map(|w| w.accounts.iter().find(|a| a.id() == id).map(|a| (w.key, w.seq, a.clone())))
            .collect();
        for (key, seq, account) in due {
            self.end_quota_wait(key, seq, Some(account));
        }
    }

    /// The task's agent that couldn't start after switching accounts: the `account_switched` event that says so.
    pub fn restart_failed(&self, task: TaskId) -> Option<u64> {
        self.accounts.waits.failed.iter().find(|(k, _)| k.task == task).map(|(_, seq)| *seq)
    }

    pub(crate) fn forget_quota_waits(&mut self, task: TaskId) {
        self.accounts.waits.forget_task(task);
    }
}

/// What an agent started again is told to go on with: that the account it used ran out and it was switched (`limit`),
/// that it was switched to another account, or, on the same account, only to go on.
pub(crate) fn continue_message(from: &str, to: &str, limit: bool) -> String {
    match (from == to, limit) {
        (true, _) => t("account.resume"),
        (false, true) => t("account.continue"),
        (false, false) => t("account.moved"),
    }
}
