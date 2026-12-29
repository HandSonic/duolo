//! What happens when an agent's account runs out of usage: another account goes on, or the agent waits until usage is
//! back (docs/design/task-accounts.md).
//!
//! An agent is in one [`Phase`] at a time, or in none:
//!
//! ```text
//! a turn failed, not said why ──> Checking ── it didn't run out ──> none
//!                                    │ it did
//! the agent says it ran out ─────────┴──> is there another account?
//!                                           │ no              │ yes
//!                                           v                 v
//!                                        Waiting ── back ──> started again ── fails ──> Retrying ── fails ──> Failed
//! ```
//!
//! Any start, and the user speaking to it, ends the phase. Waiting and Failed count as waiting for the user.
//! All of it is in memory: after a restart of Duolo nothing goes on by itself.
//!
//! The engine keeps the phases and decides. What an account's usage is now is read by the host, outside the engine's
//! lock (`duolo_host::quota_wait`), and handed over with [`Engine::limit_checked`] and [`Engine::quota_checked`]: both
//! ignore what was read for a phase that is over.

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
/// How long an account that ran out is skipped when switching, when it isn't known when it is back.
const OUT_FOR: Duration = Duration::from_secs(3600);

/// Where every agent stands whose account ran out, and which accounts did.
#[derive(Debug, Default)]
pub(crate) struct Limits {
    phases: HashMap<AgentKey, Phase>,
    /// Times in a row an agent went on after a wait and ran out again, and when it last went on.
    tries: HashMap<AgentKey, (u32, Instant)>,
    /// The accounts that ran out ([`Account::id`]), until they are chosen, reset or seen working again.
    out: HashMap<(AgentKind, String), Out>,
    /// Distinct agent-reported limits awaiting delivery to local quota observers.
    reported: Vec<(String, String)>,
    /// The number of the last [`LimitCheck`].
    last_check: u64,
}

#[derive(Debug, Clone)]
pub(crate) enum Phase {
    /// A turn failed without saying why: the host reads the account's usage.
    Checking(LimitCheck),
    /// No account can go on: until usage is back.
    Waiting(QuotaWait),
    /// A start after switching accounts failed once: tried again after [`RETRY_AFTER`].
    Retrying(Retry),
    /// It failed again: left to the user. The `account_switched` event that says so.
    Failed(u64),
}

/// An account that ran out: when, and when it is back (Unix seconds), as far as the host read it.
#[derive(Debug, Clone)]
struct Out {
    at: Instant,
    back: Option<u64>,
}

/// What was read about an account running out, when anything was.
#[derive(Debug, Clone, Default)]
pub(crate) struct Limit {
    /// When it is back (Unix seconds).
    pub back: Option<u64>,
    /// The model it ran out for; empty when not told.
    pub model: String,
}

/// A failed turn of an agent whose errors don't say whether usage ran out (`[account].checks_usage`): the host reads the
/// account's usage and answers with [`Engine::limit_checked`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LimitCheck {
    pub key: AgentKey,
    pub kind: AgentKind,
    pub account: Account,
    /// The model the turn ran on, empty when not told: its usage may be counted apart.
    pub model: String,
    /// Tells it from a later one of the same agent.
    pub seq: u64,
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

impl QuotaWait {
    /// It goes on with any account of `kind` that is free, and the user hasn't chosen one.
    fn switches(&self, kind: &AgentKind) -> bool {
        self.kind == *kind && self.any && !self.now
    }
}

/// What the usage read for a [`QuotaWait`] says to do ([`Engine::quota_checked`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WaitStep {
    /// Keep waiting; usage is back at `until` (Unix seconds) as far as known.
    Wait { until: Option<u64> },
    /// Go on, with this account when given, otherwise the one it uses now.
    GoOn(Option<Account>),
}

/// The session an agent goes on in with another account.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Went {
    /// The same one.
    On,
    /// A new one, its context being large ([`EventKind::FreshSession`]).
    Fresh,
    /// A new one: the account can't open the other's ([`Engine::leaves_for`]).
    Apart,
}

impl Went {
    fn leaving(left: bool) -> Self {
        if left {
            Self::Apart
        } else {
            Self::On
        }
    }
}

/// A start after switching accounts that failed once: since when, the account that ran out, the session it goes on in,
/// and the account it was starting with (tried again with the same one, not what is chosen now; None when that was
/// removed).
#[derive(Debug, Clone)]
pub(crate) struct Retry {
    at: Instant,
    from: String,
    went: Went,
    to: Option<Account>,
}

impl Limits {
    /// It starts, or the user took over: whatever phase it was in is over.
    pub(crate) fn end(&mut self, key: AgentKey) -> Option<Phase> {
        self.phases.remove(&key)
    }

    /// Its start failed: what the user can still act on, or usage coming back can, is as it was before.
    pub(crate) fn start_failed(&mut self, key: AgentKey, before: Option<Phase>) {
        if let Some(phase @ (Phase::Waiting(_) | Phase::Failed(_))) = before {
            self.phases.insert(key, phase);
        }
    }

    fn waiting(&self, key: AgentKey) -> Option<&QuotaWait> {
        match self.phases.get(&key) {
            Some(Phase::Waiting(wait)) => Some(wait),
            _ => None,
        }
    }

    fn waiting_mut(&mut self, key: AgentKey) -> Option<&mut QuotaWait> {
        match self.phases.get_mut(&key) {
            Some(Phase::Waiting(wait)) => Some(wait),
            _ => None,
        }
    }

    fn waits(&self) -> impl Iterator<Item = &QuotaWait> {
        self.phases.values().filter_map(|phase| match phase {
            Phase::Waiting(wait) => Some(wait),
            _ => None,
        })
    }

    fn waits_mut(&mut self) -> impl Iterator<Item = &mut QuotaWait> {
        self.phases.values_mut().filter_map(|phase| match phase {
            Phase::Waiting(wait) => Some(wait),
            _ => None,
        })
    }

    pub(crate) fn waiting_for_usage(&self, key: AgentKey) -> bool {
        self.waiting(key).is_some()
    }

    /// It waits for usage, or for its start to be tried again.
    pub(crate) fn busy(&self, key: AgentKey) -> bool {
        matches!(self.phases.get(&key), Some(Phase::Waiting(_) | Phase::Retrying(_)))
    }

    /// Replace the unassigned sequence once a contended log has caught up. A cancelled wait stays cancelled.
    pub(crate) fn recorded(&mut self, event: &duolo_core::TaskEvent) {
        let (EventKind::NoAccountLeft { agent, .. } | EventKind::AccountSwitched { agent, resumed: false, .. }) =
            event.kind
        else {
            return;
        };
        match (&event.kind, self.phases.get_mut(&AgentKey { task: event.task, agent })) {
            (EventKind::NoAccountLeft { .. }, Some(Phase::Waiting(wait))) => wait.seq = event.seq,
            (EventKind::AccountSwitched { .. }, Some(Phase::Failed(seq))) => *seq = event.seq,
            _ => {}
        }
    }

    /// An account is gone: what waits for it alone goes on with the one it uses now at the next check, and a start
    /// with it isn't tried again. Those that may switch are updated by [`Engine::waiting_accounts_are`].
    pub(crate) fn account_removed(&mut self, kind: &AgentKind, id: &str) {
        for wait in self.waits_mut().filter(|w| w.kind == *kind && !w.any) {
            wait.accounts.retain(|a| a.id() != id);
            wait.now |= wait.accounts.is_empty();
        }
        // The default account's id is the same for every agent, and it can still be started with.
        for phase in self.phases.values_mut().filter(|_| !id.is_empty()) {
            if let Phase::Retrying(retry) = phase {
                retry.to.take_if(|to| to.id() == id);
            }
        }
    }

    fn mark_out(&mut self, kind: &AgentKind, id: &str, back: Option<u64>) {
        self.out.insert((kind.clone(), id.to_string()), Out { at: Instant::now(), back });
    }

    /// The account has usage again: switching no longer skips it.
    pub(crate) fn not_out(&mut self, kind: &AgentKind, id: &str) {
        self.out.remove(&(kind.clone(), id.to_string()));
    }

    /// The host read when an account is back; nothing for one that didn't run out.
    fn note_back(&mut self, kind: &AgentKind, id: &str, back: u64) {
        if let Some(out) = self.out.get_mut(&(kind.clone(), id.to_string())) {
            out.back = Some(back);
        }
    }

    /// When a run-out account is back (Unix seconds), as far as known.
    pub(crate) fn back_at(&self, kind: &AgentKind, id: &str) -> Option<u64> {
        self.out.get(&(kind.clone(), id.to_string()))?.back
    }

    /// Not to be switched to now: it isn't back yet, or ran out lately and nobody knows when it is.
    fn is_out(&self, kind: &AgentKind, id: &str) -> bool {
        self.out.get(&(kind.clone(), id.to_string())).is_some_and(|out| match out.back {
            Some(back) => back > now_secs(),
            None => out.at.elapsed() < OUT_FOR,
        })
    }

    /// The accounts of `kind` that ran out, and how long ago.
    pub(crate) fn out_since<'a>(&'a self, kind: &'a AgentKind) -> impl Iterator<Item = (&'a str, Duration)> {
        self.out.iter().filter(move |((of, _), _)| of == kind).map(|((_, id), out)| (id.as_str(), out.at.elapsed()))
    }

    /// Account `used` of `kind` ran out: noted for the quota observers.
    fn report(&mut self, kind: &AgentKind, used: &str) {
        let limit = (kind.0.clone(), used.to_string());
        if self.reported.len() < 256 && !self.reported.contains(&limit) {
            self.reported.push(limit);
        }
    }
}

// Running out: what is said, and what follows.
impl Engine {
    pub fn take_quota_limits(&mut self) -> Vec<(String, String)> {
        std::mem::take(&mut self.accounts.limits.reported)
    }

    /// Record structured limit errors even when automatic account switching is off. Whether `error` was running out
    /// of usage, said by switching accounts or waiting.
    pub(crate) fn agent_failed(&mut self, key: AgentKey, error: &str) -> bool {
        let Ok(plugin) = self.plugin_of(key) else { return false };
        if !plugin.is_limit_error(error) {
            return false;
        }
        let kind = plugin.kind();
        self.out_of_usage(key, &kind, Limit::default());
        true
    }

    /// A turn of `key` on `model` failed without saying why: when its agent's usage can tell, the host reads it.
    pub(crate) fn turn_failed(&mut self, key: AgentKey, model: String) {
        let Ok(plugin) = self.plugin_of(key) else { return };
        if !plugin.checks_usage() || self.accounts.limits.busy(key) {
            return;
        }
        let kind = plugin.kind();
        let Some(account) = self.accounts.used.get(&key).cloned() else { return };
        let limits = &mut self.accounts.limits;
        limits.last_check += 1;
        let check = LimitCheck { key, kind, account, model, seq: limits.last_check };
        limits.phases.insert(key, Phase::Checking(check));
    }

    /// The failed turns whose account's usage is still to be read, outside the engine's lock.
    pub fn limit_checks(&self) -> Vec<LimitCheck> {
        let checks = self.accounts.limits.phases.values().filter_map(|phase| match phase {
            Phase::Checking(check) => Some(check.clone()),
            _ => None,
        });
        checks.collect()
    }

    /// The host read the usage for `check`: `ran_out` with when it is back (Unix seconds, when known), or None when
    /// it wasn't used up (or can't be read). Nothing happens when the agent started again meanwhile, or another turn
    /// failed: that one is read by itself.
    pub fn limit_checked(&mut self, check: &LimitCheck, ran_out: Option<Option<u64>>) {
        let key = check.key;
        if !matches!(self.accounts.limits.phases.get(&key), Some(Phase::Checking(now)) if now.seq == check.seq) {
            return;
        }
        self.accounts.limits.end(key);
        let Some(back) = ran_out.filter(|_| self.is_running(key)) else { return };
        self.out_of_usage(key, &check.kind, Limit { back, model: check.model.clone() });
    }

    /// The account `key` runs with ran out: another one goes on, or it waits.
    fn out_of_usage(&mut self, key: AgentKey, kind: &AgentKind, limit: Limit) {
        // Reported again while it already waits (or is being restarted).
        if self.accounts.limits.busy(key) {
            return;
        }
        let used = self.used_account(key).id();
        // An account chosen for the task: only that one, so it waits rather than using up the others. Chosen while it
        // ran with another, it goes on with the task's own, leaving the one chosen for its kind as it is.
        let own = self.task_account(key);
        let next = match &own {
            Some(account) => {
                self.accounts.limits.report(kind, &used);
                self.accounts.limits.mark_out(kind, &used, limit.back);
                Some(account.clone()).filter(|a| a.id() != used)
            }
            None => self.ran_out(kind, &used, limit.back),
        };
        match next {
            Some(account) => self.restart_after_limit(key, &used, account),
            None => self.wait_for_quota(key, kind, &used, own, limit),
        }
    }

    /// Account `used` of `kind` ran out (a session's or a review's; `back`: when it is back, when that was read):
    /// noted for the quota observers, and, while switching automatically, the account to go on with: the chosen one
    /// when something else already moved on from `used`, otherwise the next one that hasn't run out lately, chosen
    /// from now on. None when switching is off or every account ran out lately.
    pub(crate) fn ran_out(&mut self, kind: &AgentKind, used: &str, back: Option<u64>) -> Option<Account> {
        self.accounts.limits.report(kind, used);
        if self.auto_switch_account() != Some(true) {
            return None;
        }
        self.accounts.limits.mark_out(kind, used, back);
        let free = |a: &Account| {
            !self.account_note(kind, &a.id()).paused && !self.accounts.limits.is_out(kind, &a.id()) && a.id() != used
        };
        // Something else already moved on, unless to an account that has run out too.
        let chosen = self.chosen_account(kind);
        if free(&chosen) {
            return Some(chosen);
        }
        let next = next_account(&self.ordered_accounts(kind).ok()?, used, &free)?;
        // Not saved, it is the next one for this agent all the same.
        if let Err(err) = self.save_chosen_account(kind, &next.id()) {
            eprintln!("cannot save the switched account: {err:#}");
        }
        Some(next)
    }

    /// Stops the agent whose account `from` ran out and starts it again with account `to`: in a new session when its
    /// context is large, otherwise the same one, told to go on. Said in the task ([`EventKind::AccountSwitched`]); a
    /// start that fails is tried once more ([`Engine::retry_restarts`]).
    pub(crate) fn restart_after_limit(&mut self, key: AgentKey, from: &str, to: Account) {
        // Told what to do by a handoff then.
        let left = self.leaves_for(key, &to);
        let large = if self.fresh_session_on_switch() && !left { self.large_context(key) } else { None };
        if let Some(context) = large {
            match self.fresh_session(key, context, &to) {
                Ok(next) if self.is_running(next) => return self.switched(next, from, &to.id(), Went::Fresh, true),
                Ok(next) => return self.retry_later(next, from, Went::Fresh, to),
                Err(err) => eprintln!("fresh session after switching accounts: {err:#}"),
            }
        }
        self.preserve_unsent(key);
        self.stop_agent(key);
        if self.spawn_as(key, false, Some(&to)).is_ok() {
            if !left {
                self.queue_message(key, continue_message(from, &to.id(), true));
            }
            self.switched(key, from, &to.id(), Went::leaving(left), true);
        } else {
            self.retry_later(key, from, Went::leaving(left), to);
        }
    }

    fn retry_later(&mut self, key: AgentKey, from: &str, went: Went, to: Account) {
        let retry = Retry { at: Instant::now(), from: from.to_string(), went, to: Some(to) };
        self.accounts.limits.phases.insert(key, Phase::Retrying(retry));
    }

    /// Starts after switching accounts that failed: tried once more after [`RETRY_AFTER`]; failing again is said in
    /// the task and waits for the user ([`Engine::restart_failed`]). Starting an agent is quick: called with each
    /// snapshot.
    pub fn retry_restarts(&mut self) {
        let due = |(key, phase): (&AgentKey, &Phase)| match phase {
            Phase::Retrying(retry) if retry.at.elapsed() >= RETRY_AFTER => Some((*key, retry.clone())),
            _ => None,
        };
        let due: Vec<(AgentKey, Retry)> = self.accounts.limits.phases.iter().filter_map(due).collect();
        for (key, Retry { from, went, to, .. }) in due {
            self.accounts.limits.end(key);
            let Some(to) = to.or_else(|| self.account_to_use(key)) else { continue };
            if self.state.task(key.task).and_then(|t| t.agent(key.agent)).is_none() {
                continue;
            }
            let resumed = self.spawn_as(key, false, Some(&to)).is_ok();
            // A new session is told what to do by its handoff; the same one is told to go on.
            if resumed && went == Went::On {
                self.queue_message(key, continue_message(&from, &to.id(), true));
            }
            self.switched(key, &from, &to.id(), went, resumed);
        }
    }

    /// Says in the task that agent `key` went on with account `to` after `from` ran out; one that couldn't start
    /// then waits for the user.
    fn switched(&mut self, key: AgentKey, from: &str, to: &str, went: Went, resumed: bool) {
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
            self.accounts.limits.phases.insert(key, Phase::Failed(seq.unwrap_or_default()));
        }
    }
}

// Waiting for usage to come back.
impl Engine {
    /// Account `used` ran out and no account can go on: wait for usage to come back, said in the task
    /// ([`EventKind::NoAccountLeft`]). `only`: the account chosen for the task, the one it may go on with.
    pub(crate) fn wait_for_quota(
        &mut self,
        key: AgentKey,
        kind: &AgentKind,
        used: &str,
        only: Option<Account>,
        limit: Limit,
    ) {
        let any = only.is_none() && self.auto_switch_account() == Some(true);
        let accounts: Vec<Account> = match only {
            Some(account) => vec![account],
            None if any => self.accounts_to_wait_for(kind, used),
            None => self.accounts_of(kind).unwrap_or_default().into_iter().filter(|a| a.id() == used).collect(),
        };
        let limits = &self.accounts.limits;
        let until = |a: &Account| limit.back.filter(|_| a.id() == used).or_else(|| limits.back_at(kind, &a.id()));
        let until = accounts.iter().filter_map(until).min();
        let tries = match limits.tries.get(&key) {
            Some(&(tries, at)) if at.elapsed() < TRIES_FOR => tries,
            _ => 0,
        };
        // Its account was removed: nothing to wait for, so it goes on with the one it uses now.
        let now = accounts.is_empty();
        let event = EventKind::NoAccountLeft { agent: key.agent, resets_at: until.map(|s| s * 1000) };
        let seq = self.record(key.task, event).unwrap_or_default();
        let wait = QuotaWait {
            key,
            kind: kind.clone(),
            seq,
            since: now_secs(),
            used: used.into(),
            until,
            accounts,
            any,
            model: limit.model,
            tries,
            now,
        };
        self.accounts.limits.phases.insert(key, Phase::Waiting(wait));
    }

    /// What waits for usage to come back, for the host to check against the accounts' usage.
    pub fn quota_waits(&self) -> Vec<QuotaWait> {
        self.accounts.limits.waits().cloned().collect()
    }

    /// The task's agent waiting for usage.
    pub fn quota_wait(&self, task: TaskId) -> Option<&QuotaWait> {
        self.accounts.limits.waits().find(|w| w.key.task == task)
    }

    /// What the host read for the wait `read`: when accounts that are used up are back (`back`, by [`Account::id`]), and
    /// what follows. Nothing when the wait is over or has changed since (another account may go on, or the user chose
    /// one): the next check reads for that.
    pub fn quota_checked(&mut self, read: &QuotaWait, back: &[(String, u64)], next: WaitStep) {
        if self.accounts.limits.waiting(read.key) != Some(read) {
            return;
        }
        for (id, back) in back {
            self.accounts.limits.note_back(&read.kind, id, *back);
        }
        match next {
            WaitStep::Wait { until } => {
                if let Some(wait) = self.accounts.limits.waiting_mut(read.key) {
                    wait.until = until;
                }
            }
            WaitStep::GoOn(account) => self.end_quota_wait(read.key, account),
        }
    }

    /// Usage is back: the waiting agent goes on, with `account` when given (one of [`QuotaWait::accounts`]),
    /// otherwise the one it uses now. An account the user chose meanwhile (the task's own, or one that woke it:
    /// [`QuotaWait::now`]) wins over what was read for the wait.
    pub(crate) fn end_quota_wait(&mut self, key: AgentKey, account: Option<Account>) {
        let Some(wait) = self.accounts.limits.waiting(key) else { return };
        let to = if wait.now || self.task_account(key).is_some() {
            self.account_to_use(key)
        } else {
            // A timeout without a reading must respect the same candidates as a successful refresh.
            match account {
                Some(a) => Some(a).filter(|a| wait.accounts.contains(a)),
                None => {
                    let chosen = self.chosen_account_id(&wait.kind);
                    wait.accounts.iter().find(|a| a.id() == chosen).or(wait.accounts.first()).cloned()
                }
            }
        };
        let (Some(to), tries) = (to, wait.tries + 1) else { return };
        self.accounts.limits.end(key);
        self.accounts.limits.tries.insert(key, (tries, Instant::now()));
        let from = self.used_account(key).id();
        self.restart_after_limit(key, &from, to);
    }

    /// Wait in the user's order. With no other eligible account, only resume the one already in use.
    pub(crate) fn accounts_to_wait_for(&self, kind: &AgentKind, used: &str) -> Vec<Account> {
        let all = self.ordered_accounts(kind).unwrap_or_default();
        let enabled = |a: &Account| !self.account_note(kind, &a.id()).paused;
        let any = all.iter().any(enabled);
        all.into_iter().filter(|a| if any { enabled(a) } else { a.id() == used }).collect()
    }

    /// The accounts of `kind` are `all` now, in the user's order: every automatic wait is updated together. A pinned task
    /// or a manual choice keeps its account.
    pub(crate) fn waiting_accounts_are(&mut self, kind: &AgentKind, all: &[Account]) {
        let on: Vec<_> = all.iter().filter(|a| !self.account_note(kind, &a.id()).paused).cloned().collect();
        for wait in self.accounts.limits.waits_mut().filter(|w| w.switches(kind)) {
            let next =
                if on.is_empty() { all.iter().filter(|a| a.id() == wait.used).cloned().collect() } else { on.clone() };
            if wait.accounts != next {
                wait.now = next.is_empty();
                wait.accounts = next;
                wait.until = None;
            }
        }
    }

    /// The user chose an account of `kind`: what waits goes on with it, except tasks with their own account.
    pub(crate) fn wake_quota_waits(&mut self, kind: &AgentKind) {
        let waits = self.accounts.limits.waits().filter(|w| w.kind == *kind && self.task_account(w.key).is_none());
        for key in waits.map(|w| w.key).collect::<Vec<_>>() {
            self.wake_quota_wait(key);
        }
    }

    /// What `key` waits for goes on at the next check, with the account it uses then.
    pub(crate) fn wake_quota_wait(&mut self, key: AgentKey) {
        if let Some(wait) = self.accounts.limits.waiting_mut(key) {
            wait.now = true;
        }
    }

    /// The agents that go on when account `id` has usage again ([`Engine::limit_reset`]).
    pub(crate) fn waiting_for_account(&self, kind: &AgentKind, id: &str) -> Vec<AgentKey> {
        let waits = self.accounts.limits.waits().filter(|w| w.kind == *kind && !w.now);
        waits.filter(|w| w.accounts.iter().any(|a| a.id() == id)).map(|w| w.key).collect()
    }

    /// One of the account's usage-limit resets was spent: it no longer counts as run out when switching, and what
    /// waits for it goes on with it now. Except what the user already woke with another account ([`QuotaWait::now`]):
    /// it goes on with that one at the next check.
    pub fn limit_reset(&mut self, kind: &AgentKind, id: &str) {
        self.accounts.limits.not_out(kind, id);
        let waits = self.accounts.limits.waits().filter(|w| w.kind == *kind && !w.now);
        let due = waits.filter_map(|w| Some((w.key, w.accounts.iter().find(|a| a.id() == id)?.clone())));
        for (key, account) in due.collect::<Vec<_>>() {
            self.end_quota_wait(key, Some(account));
        }
    }

    /// It ran out of usage, tried again by itself and goes on: starting it again would cut that short.
    pub(crate) fn goes_on_itself(&mut self, key: AgentKey) {
        let Some(kind) = self.accounts.limits.waiting(key).map(|w| w.kind.clone()) else { return };
        self.accounts.limits.end(key);
        let used = self.used_account(key).id();
        self.accounts.limits.not_out(&kind, &used);
    }
}

// The user steps in.
impl Engine {
    /// The user's "Try now" / "Try again": the task's agent that waits for usage or failed to start goes on now, with
    /// the account it uses now. Nothing waiting any more (it went on by itself meanwhile) is `TaskChanged`: what the
    /// user saw is gone, and the agent that went on isn't stopped. A start that fails is the user's error to see.
    pub fn restart_agent(&mut self, task: TaskId) -> Result<()> {
        let stopped = |(key, phase): (&AgentKey, &Phase)| {
            (key.task == task && matches!(phase, Phase::Waiting(_) | Phase::Failed(_))).then_some(*key)
        };
        let key = self.accounts.limits.phases.iter().find_map(stopped);
        self.restart_now(key.ok_or(UserError::TaskChanged)?)
    }

    /// Stops `key` and starts it again with the account it uses now, told to go on. When the start fails, what it
    /// waited for is kept: the button, and going on by itself. Neither waiting nor failed to start: the user switched
    /// accounts with enough usage left.
    pub(crate) fn restart_now(&mut self, key: AgentKey) -> Result<()> {
        let from = self.used_account(key).id();
        let to = self.account_to_use(key).ok_or(UserError::AgentNotRunning)?;
        let limit = matches!(self.accounts.limits.phases.get(&key), Some(Phase::Waiting(_) | Phase::Failed(_)));
        // Told what to do by a handoff then.
        let left = self.leaves_for(key, &to);
        self.preserve_unsent(key);
        self.stop_agent(key);
        self.spawn_as(key, false, Some(&to))?;
        self.accounts.limits.tries.remove(&key);
        if !left {
            self.queue_message(key, continue_message(&from, &to.id(), limit));
        }
        // Said in the task only after a usage limit: the event says the old account ran out, and a switch the user
        // chose is theirs to know.
        if limit && to.id() != from {
            self.switched(key, &from, &to.id(), Went::leaving(left), true);
        }
        Ok(())
    }

    /// The user spoke to the agent: it no longer waits on its own.
    pub(crate) fn user_took_over(&mut self, key: AgentKey) {
        self.accounts.limits.end(key);
        self.accounts.limits.tries.remove(&key);
    }

    /// The task's agent that couldn't start after switching accounts: the `account_switched` event that says so.
    pub fn restart_failed(&self, task: TaskId) -> Option<u64> {
        self.accounts.limits.phases.iter().find_map(|(key, phase)| match phase {
            Phase::Failed(seq) if key.task == task => Some(*seq),
            _ => None,
        })
    }

    pub(crate) fn forget_quota_waits(&mut self, task: TaskId) {
        self.accounts.limits.phases.retain(|k, _| k.task != task);
        self.accounts.limits.tries.retain(|k, _| k.task != task);
    }
}

/// The account to switch to when `used` ran out: the next `free` one in order. `used` may have been removed since it
/// started: then from the first on.
fn next_account(accounts: &[Account], used: &str, free: &dyn Fn(&Account) -> bool) -> Option<Account> {
    let start = accounts.iter().position(|a| a.id() == used).map_or(0, |at| at + 1);
    (0..accounts.len()).map(|i| &accounts[(start + i) % accounts.len()]).find(|a| free(a)).cloned()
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

#[cfg(test)]
mod tests {
    use super::*;
    use duolo_agent::AccountSource;

    #[test]
    fn the_next_free_account_in_order_goes_on() {
        let accounts: Vec<_> =
            ["a", "b", "c"].map(|id| Account { dir: Some(id.into()), source: AccountSource::Duolo }).into();
        let next = |used: &str, out: &[&str]| {
            next_account(&accounts, used, &|a| a.id() != used && !out.contains(&a.id().as_str())).map(|a| a.id())
        };
        assert_eq!(next("a", &["b"]).as_deref(), Some("c"));
        assert_eq!(next("c", &[]).as_deref(), Some("a"));
        assert_eq!(next("c", &["a", "b"]), None);
        assert_eq!(next("removed", &[]).as_deref(), Some("a"));
    }

    #[test]
    fn an_account_is_skipped_until_it_is_back_or_for_an_hour() {
        let (kind, mut limits) = (AgentKind("claude".into()), Limits::default());
        limits.note_back(&kind, "a", now_secs() + 600);
        assert!(!limits.is_out(&kind, "a") && limits.back_at(&kind, "a").is_none(), "it didn't run out");
        limits.mark_out(&kind, "a", None);
        assert!(limits.is_out(&kind, "a"));
        limits.note_back(&kind, "a", now_secs() - 1);
        assert!(!limits.is_out(&kind, "a"));
        // Out again: what was read before is old.
        limits.mark_out(&kind, "a", None);
        assert!(limits.is_out(&kind, "a") && limits.back_at(&kind, "a").is_none());
        limits.not_out(&kind, "a");
        assert!(!limits.is_out(&kind, "a"));
    }

    /// Whatever failed about a start, the agent is in one phase only, and one the user can act on isn't lost.
    #[test]
    fn a_failed_start_keeps_only_what_can_still_go_on() {
        let (key, mut limits) = (AgentKey { task: TaskId(1), agent: 0 }, Limits::default());
        limits.phases.insert(key, Phase::Failed(7));
        let before = limits.end(key);
        assert!(limits.phases.is_empty());
        limits.start_failed(key, before);
        assert!(matches!(limits.phases.get(&key), Some(Phase::Failed(7))));
        let retry = Retry { at: Instant::now(), from: String::new(), went: Went::On, to: None };
        limits.end(key);
        limits.start_failed(key, Some(Phase::Retrying(retry)));
        assert!(limits.phases.is_empty(), "the user's own start failed: not tried again behind their back");
    }
}
