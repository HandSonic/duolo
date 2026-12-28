//! 多个账号（见 `duolo_agent::Account`）：每种 Agent 用哪个账号；一个账号的额度用完时换下一个，接着原来的会话继续做。
//!
//! 额度用完由 Agent 自己报（钩子、聊天协议里的错误类型，插件的 `[account].limit_errors`），不认画面上的字。
//! 换账号就是换启动时的环境变量：结束现在的进程，用新账号接着同一次会话启动，再让它继续。
//! 对话记录在各个账号之间共用（账号文件夹里链接到默认文件夹），所以接得回来。
//! 会话的上下文太大时不接回（新账号要把它整个重读一遍），开新会话接着做，见 docs/agents.md「额度用完换账号」。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::Result;
use duolo_agent::{Account, Context, Home, Registry};
use duolo_core::process::{output_within, OneShot, Prompted};
use duolo_core::settings::AccountNote;
use duolo_core::{AgentKey, AgentKind, AgentRole, Settings, TaskId, UserError};

use crate::engine::Engine;
use crate::quota_wait::Went;

/// 换账号时，写代码的 Agent 的上下文到了模型窗口的这个比例（%），就开新会话接着做，不接回原来的会话。
const FRESH_SESSION_PERCENT: u64 = 15;
/// The longest name an account can be given.
const ACCOUNT_NAME_MAX: usize = 60;
/// Said in the handoff to a session of another account.
const APART_INTRO: &str = "An earlier session worked on it in this folder with another account, whose conversations \
this one can't open, so you get this handoff instead.";

#[derive(Debug, Default)]
pub(crate) struct Accounts {
    /// 每种 Agent 选的账号（`settings.json` 的 `accounts`）。
    chosen: BTreeMap<String, String>,
    /// 额度用完时自动换账号（`settings.json` 的 `auto_switch_account`）。
    auto_switch: bool,
    /// 换账号时上下文太大就开新会话（`settings.json` 的 `fresh_session_on_switch`）。
    fresh_session: bool,
    /// The names and pauses the user gave accounts (`account_notes` in `settings.json`).
    notes: BTreeMap<String, BTreeMap<String, AccountNote>>,
    /// The order the user gave them (`account_order`).
    order: BTreeMap<String, Vec<String>>,
    /// Failed turns whose account's usage the host still has to read ([`Engine::limit_checks`]).
    pub(crate) checks: HashMap<AgentKey, LimitCheck>,
    /// The number of the last one.
    last_check: u64,
    /// 每个正在运行的 Agent 用的是哪个账号（启动时定下）。
    pub(crate) used: HashMap<AgentKey, Account>,
    /// One restart may use a fallback while the persisted global choice stays in effect.
    pub(crate) restart_account: Option<(duolo_core::TaskId, Account)>,
    /// 额度用完的账号，什么时候发现的。
    exhausted: HashMap<(AgentKind, String), Instant>,
    /// When a run-out account's usage is back (Unix seconds), as the host read it from its usage: switching skips it
    /// until then instead of for an hour.
    exhausted_until: HashMap<(AgentKind, String), u64>,
    /// Agents waiting out a usage limit and restarts to try again ([`crate::quota_wait`]).
    pub(crate) waits: crate::quota_wait::Waits,
    /// Distinct agent-reported limits awaiting delivery to local quota observers.
    reported_limits: Vec<(String, String)>,
    /// Goes up whenever the chosen accounts or the switches change, here or from a phone ([`Engine::accounts_rev`]).
    rev: u64,
}

impl Accounts {
    pub(crate) fn new(settings: &Settings) -> Self {
        Self {
            chosen: settings.accounts.clone(),
            notes: settings.account_notes.clone(),
            order: settings.account_order.clone(),
            auto_switch: settings.auto_switch_account.unwrap_or(true),
            fresh_session: settings.fresh_session_on_switch.unwrap_or(true),
            ..Default::default()
        }
    }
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

/// Prepared without changing the task. Only the successful launch commits the new session and its handoff.
#[derive(Default)]
pub(crate) struct SessionChange {
    pub account: Option<String>,
    pub leave: bool,
    pub handoff: Option<String>,
}

impl SessionChange {
    pub fn apply(&self, agent: &mut duolo_core::AgentSpec) {
        if let Some(account) = &self.account {
            agent.session_account = Some(account.clone());
        }
        if self.leave {
            agent.imported = false;
            agent.launched = false;
            agent.session = None;
            agent.resume_note = None;
            if self.handoff.is_some() {
                agent.prompt.clone_from(&self.handoff);
            }
        }
    }
}

/// Owned inputs for one account listing. Directory scans and login reads happen after releasing the engine.
#[derive(Debug)]
pub struct AccountReader {
    plugin: duolo_agent::Plugin,
    root: PathBuf,
    home: Home,
    notes: BTreeMap<String, AccountNote>,
    order: Vec<String>,
    settings: PathBuf,
    env_remove: Vec<String>,
}

/// One scan supplies the same accounts, numbers and order to the desktop, phones and CLI.
#[derive(Debug)]
pub struct AccountList {
    pub accounts: Vec<Account>,
    numbers: HashMap<String, usize>,
    first: String,
}

impl AccountList {
    pub fn number(&self, id: &str) -> usize {
        self.numbers.get(id).copied().unwrap_or_default()
    }

    pub fn chosen(&self, id: String) -> String {
        if self.numbers.contains_key(&id) {
            id
        } else {
            self.first.clone()
        }
    }
}

impl AccountReader {
    fn removed(&self, account: &Account) -> bool {
        self.notes.get(&account.id()).is_some_and(|n| n.removed)
    }

    pub fn removed_count(&self) -> usize {
        if !self.notes.values().any(|n| n.removed) {
            return 0;
        }
        self.plugin.account_folders(&self.root, &self.home).iter().filter(|a| self.removed(a)).count()
    }

    pub fn read(&self) -> AccountList {
        let folders = self.plugin.account_folders(&self.root, &self.home);
        let mut rows = self.plugin.numbered_accounts(folders, &self.home, |a| self.removed(a));
        if rows.is_empty() {
            rows.push((Account::default_account(), 0));
        }
        let first = rows[0].0.id();
        let numbers = rows.iter().map(|(account, number)| (account.id(), *number)).collect();
        let mut accounts: Vec<_> = rows.into_iter().map(|(a, _)| a).collect();
        order_by(&mut accounts, &self.order);
        AccountList { accounts, numbers, first }
    }

    /// Resolve the selected account from the same scan as the fallback.
    pub(crate) fn selected(&self, id: String) -> Account {
        let list = self.read();
        let chosen = list.chosen(id);
        list.accounts.into_iter().find(|a| a.id() == chosen).unwrap_or_else(Account::default_account)
    }

    pub fn usage_targets(&self, list: &AccountList) -> Vec<crate::usage::UsageTarget> {
        let Some(source) = self.plugin.usage_source().and_then(duolo_agent::usage_source) else { return Vec::new() };
        let settings = Settings::load(&self.settings).unwrap_or_default();
        let home = self.home.with_vars(settings.env_for(self.plugin.id()));
        list.accounts
            .iter()
            .map(|account| {
                let note = self.notes.get(&account.id()).cloned().unwrap_or_default();
                crate::usage::UsageTarget::new(
                    source,
                    self.plugin.clone(),
                    account.clone(),
                    note,
                    home.clone(),
                    self.env_remove.clone(),
                )
            })
            .collect()
    }
}

/// An account on its way out ([`Engine::account_removal`]).
#[derive(Debug)]
pub(crate) struct Removal {
    reader: AccountReader,
    kind: AgentKind,
    id: String,
    /// The folder of one added in Duolo. A sign-in from elsewhere only leaves the list, and can be brought back.
    own: Option<PathBuf>,
    /// Where a folder goes that holds something only it has.
    keep_in: PathBuf,
}

/// The accounts before and after, for [`Engine::account_removed`].
#[derive(Debug)]
pub(crate) struct Removed {
    kind: AgentKind,
    id: String,
    own: bool,
    before: AccountList,
    after: AccountList,
}

impl Removal {
    /// Scans the accounts and puts the folder away: not under the engine's lock.
    pub fn run(mut self) -> Result<Removed> {
        let before = self.reader.read();
        match &self.own {
            Some(dir) => self.put_away(dir)?,
            // The only one stays: there would be none to start with.
            None if before.accounts.len() < 2 || !before.accounts.iter().any(|a| a.id() == self.id) => {
                return Err(UserError::AccountNotFound.into());
            }
            None => self.reader.notes.entry(self.id.clone()).or_default().removed = true,
        }
        let after = self.reader.read();
        Ok(Removed { kind: self.kind, id: self.id, own: self.own.is_some(), before, after })
    }

    fn put_away(&self, dir: &Path) -> Result<()> {
        let plugin = &self.reader.plugin;
        if plugin.sessions_apart() || plugin.keeps_own_files(dir) {
            // Move the whole profile in one operation: the database, WAL and other session files stay together.
            // If the move fails, leave the original untouched. Never enumerate backups as active accounts.
            std::fs::create_dir_all(&self.keep_in)?;
            let name = dir.file_name().ok_or(UserError::AccountNotFound)?.to_string_lossy();
            std::fs::rename(dir, self.keep_in.join(format!("{name}-{}", uuid::Uuid::new_v4())))?;
        } else {
            // Only a sign-in is left in it: shared conversations remain at the other end of the links.
            std::fs::remove_dir_all(dir)?;
        }
        Ok(())
    }
}

/// What [`Engine::chosen_accounts`] needs of every agent, taken under the lock.
#[derive(Debug)]
pub struct ChosenReader(Vec<(AgentKind, AccountReader, String)>);

impl ChosenReader {
    /// Scans the account folders and reads their sign-ins.
    pub fn read(self) -> crate::env::ChosenAccounts {
        self.0.into_iter().map(|(kind, reader, chosen)| (kind, reader.selected(chosen))).collect()
    }
}

fn order_by(accounts: &mut [Account], order: &[String]) {
    if !order.is_empty() {
        let positions: HashMap<_, _> = order.iter().enumerate().map(|(i, id)| (id, i)).collect();
        accounts.sort_by_cached_key(|a| positions.get(&a.id()).copied().unwrap_or(usize::MAX));
    }
}

impl Engine {
    /// 在 Duolo 里添加的账号放在哪里。
    pub(crate) fn own_accounts(&self, kind: &AgentKind) -> PathBuf {
        self.paths.root().join("accounts").join(&kind.0)
    }

    /// 这种 Agent 能用的账号，第一个是默认的。只看文件夹，很快。
    pub fn accounts_of(&self, kind: &AgentKind) -> Result<Vec<Account>> {
        let plugin = self.agents.get(kind)?;
        let mut found = plugin.account_folders(&self.own_accounts(kind), &self.live.home);
        // Before looking for the same login twice: one kept in a folder of its own stays when the other was removed.
        found.retain(|a| !self.account_note(kind, &a.id()).removed);
        if found.is_empty() {
            // The ones left are gone from the disk: there is always one to start with.
            found.push(Account::default_account());
        }
        Ok(plugin.one_per_login(found, &self.live.home))
    }

    /// Copy only in-memory inputs under the lock; call `read` on the result outside it.
    pub fn account_reader(&self, kind: &AgentKind) -> Result<AccountReader> {
        Ok(AccountReader {
            plugin: self.agents.get(kind)?.clone(),
            root: self.own_accounts(kind),
            home: self.live.home.clone(),
            notes: self.accounts.notes.get(&kind.0).cloned().unwrap_or_default(),
            order: self.accounts.order.get(&kind.0).cloned().unwrap_or_default(),
            settings: self.paths.settings_file(),
            env_remove: self.agents.env_remove(),
        })
    }

    /// Lists the accounts taken off the list again.
    pub fn restore_accounts(&mut self, kind: &AgentKind) -> Result<()> {
        let mut notes = self.accounts.notes.clone();
        if let Some(of) = notes.get_mut(&kind.0) {
            of.values_mut().for_each(|note| note.removed = false);
        }
        self.save_account_notes(notes, self.accounts.order.clone())?;
        self.refresh_waiting_accounts(kind);
        Ok(())
    }

    /// The account new tasks of each agent use, for [`crate::check_environment`]: call `read` on it outside the lock.
    pub fn chosen_accounts(&self) -> ChosenReader {
        let kinds = self.agents.iter().map(|p| p.kind());
        let of = |kind: AgentKind| {
            let reader = self.account_reader(&kind).ok()?;
            let chosen = self.chosen_account_id(&kind);
            Some((kind, reader, chosen))
        };
        ChosenReader(kinds.filter_map(of).collect())
    }

    /// Its accounts in the order the user gave them, which is the one they are switched in; the rest as they were added.
    pub fn ordered_accounts(&self, kind: &AgentKind) -> Result<Vec<Account>> {
        let mut accounts = self.accounts_of(kind)?;
        if let Some(order) = self.accounts.order.get(&kind.0) {
            order_by(&mut accounts, order);
        }
        Ok(accounts)
    }

    /// What the user set for an account.
    pub fn account_note(&self, kind: &AgentKind, id: &str) -> AccountNote {
        self.accounts.notes.get(&kind.0).and_then(|notes| notes.get(id)).cloned().unwrap_or_default()
    }

    /// Names an account; an empty name goes back to who is signed in.
    pub fn rename_account(&mut self, kind: &AgentKind, id: &str, name: &str) -> Result<()> {
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        self.change_note(kind, id, |note| note.name = name.chars().take(ACCOUNT_NAME_MAX).collect())
    }

    /// Leaves an account out when switching automatically, or no longer.
    pub fn pause_account(&mut self, kind: &AgentKind, id: &str, paused: bool) -> Result<()> {
        self.change_note(kind, id, |note| note.paused = paused)?;
        // What waits may go on with one more account, or one less.
        self.refresh_waiting_accounts(kind);
        Ok(())
    }

    /// Notes which values for reading an account's usage are in the credential store now: `saved` are, `cleared` aren't.
    pub fn note_usage_keys(&mut self, kind: &AgentKind, id: &str, saved: &[String], cleared: &[String]) -> Result<()> {
        self.change_note(kind, id, |note| {
            note.usage_keys.retain(|name| !cleared.contains(name) && !saved.contains(name));
            note.usage_keys.extend(saved.iter().cloned());
            note.usage_keys.sort();
        })
    }

    /// Puts an agent's accounts in this order (their ids). One added meanwhile, not in it, stays last.
    pub fn order_accounts(&mut self, kind: &AgentKind, ids: Vec<String>) -> Result<()> {
        let accounts = self.accounts_of(kind)?;
        let mut order = self.accounts.order.clone();
        let mut seen = std::collections::HashSet::new();
        let ids = ids.into_iter().filter(|id| accounts.iter().any(|a| a.id() == *id) && seen.insert(id.clone()));
        order.insert(kind.0.clone(), ids.collect());
        self.save_account_notes(self.accounts.notes.clone(), order)?;
        self.refresh_waiting_accounts(kind);
        Ok(())
    }

    fn change_note(&mut self, kind: &AgentKind, id: &str, change: impl FnOnce(&mut AccountNote)) -> Result<()> {
        if !self.accounts_of(kind)?.iter().any(|a| a.id() == id) {
            return Err(UserError::AccountNotFound.into());
        }
        let mut notes = self.accounts.notes.clone();
        let of = notes.entry(kind.0.clone()).or_default();
        change(of.entry(id.to_string()).or_default());
        self.save_account_notes(notes, self.accounts.order.clone())
    }

    /// Like [`Engine::save_account_settings`], for what the user set for accounts.
    fn save_account_notes(
        &mut self,
        mut notes: BTreeMap<String, BTreeMap<String, AccountNote>>,
        order: BTreeMap<String, Vec<String>>,
    ) -> Result<()> {
        notes.values_mut().for_each(|of| of.retain(|_, note| *note != AccountNote::default()));
        notes.retain(|_, of| !of.is_empty());
        Settings::update(&self.paths.settings_file(), |settings| {
            settings.account_notes.clone_from(&notes);
            settings.account_order.clone_from(&order);
        })?;
        self.accounts.notes = notes;
        self.accounts.order = order;
        self.accounts.rev += 1;
        Ok(())
    }

    /// The id of the account chosen for `kind` (the default's is empty), as remembered: nothing is read.
    pub fn chosen_account_id(&self, kind: &AgentKind) -> String {
        self.accounts.chosen.get(&kind.0).cloned().unwrap_or_default()
    }

    /// The account new tasks use; the first one when the folder of the one chosen is gone.
    pub fn chosen_account(&self, kind: &AgentKind) -> Account {
        let id = self.accounts.chosen.get(&kind.0).cloned().unwrap_or_default();
        let mut accounts = self.accounts_of(kind).unwrap_or_default();
        match accounts.iter().position(|a| a.id() == id) {
            Some(at) => accounts.swap_remove(at),
            None => accounts.into_iter().next().unwrap_or_else(Account::default_account),
        }
    }

    /// 选账号（`id` 见 [`Account::id`]）：之后启动的用它，正在运行的不受影响。
    pub fn choose_account(&mut self, kind: &AgentKind, id: &str) -> Result<()> {
        if !self.accounts_of(kind)?.iter().any(|a| a.id() == id) {
            return Err(UserError::AccountNotFound.into());
        }
        let mut chosen = self.accounts.chosen.clone();
        chosen.insert(kind.0.clone(), id.to_string());
        self.save_account_settings(chosen, self.accounts.auto_switch, self.accounts.fresh_session)?;
        self.accounts.exhausted.remove(&(kind.clone(), id.to_string()));
        self.accounts.exhausted_until.remove(&(kind.clone(), id.to_string()));
        self.wake_quota_waits(kind);
        Ok(())
    }

    /// One of the account's usage-limit resets was spent: it no longer counts as run out when switching, and what
    /// waits for it goes on now.
    pub fn limit_reset(&mut self, kind: &AgentKind, id: &str) {
        self.not_exhausted(kind, id);
        self.reset_quota_waits(kind, id);
    }

    /// The account has usage again: switching no longer skips it.
    pub(crate) fn not_exhausted(&mut self, kind: &AgentKind, id: &str) {
        self.accounts.exhausted.remove(&(kind.clone(), id.to_string()));
        self.accounts.exhausted_until.remove(&(kind.clone(), id.to_string()));
    }

    /// The host read from a run-out account's usage when it is back (Unix seconds).
    pub fn note_exhausted_until(&mut self, kind: &AgentKind, id: &str, until: u64) {
        let key = (kind.clone(), id.to_string());
        if self.accounts.exhausted.contains_key(&key) {
            self.accounts.exhausted_until.insert(key, until);
        }
    }

    /// When a run-out account is back (Unix seconds), as far as known.
    pub(crate) fn exhausted_until(&self, kind: &AgentKind, id: &str) -> Option<u64> {
        self.accounts.exhausted_until.get(&(kind.clone(), id.to_string())).copied()
    }

    /// The account of `kind` phones know by `token` ([`account_token`]): its folder.
    pub fn account_by_token(&self, kind: &AgentKind, token: &str) -> Option<String> {
        self.accounts_of(kind).ok()?.iter().map(Account::id).find(|id| account_token(id) == token)
    }

    /// The kind of agent writing in the task.
    pub fn writer_kind(&self, task: TaskId) -> Option<AgentKind> {
        self.state.task(task)?.agent_with_role(AgentRole::Writer).map(|w| w.kind.clone())
    }

    /// [`Engine::choose_account`] by the id phones know it by ([`account_token`]).
    pub fn choose_account_by_token(&mut self, kind: &AgentKind, token: &str) -> Result<()> {
        let id = self
            .accounts_of(kind)?
            .iter()
            .map(Account::id)
            .find(|id| account_token(id) == token)
            .ok_or(UserError::AccountNotFound)?;
        self.choose_account(kind, &id)
    }

    /// The phone names the change so its undo can compare against it under the settings file lock.
    pub fn change_account(
        &mut self,
        kind: &AgentKind,
        token: &str,
        previous: &str,
        version: &str,
        expected: Option<&str>,
    ) -> Result<()> {
        let accounts: Vec<String> = self.accounts_of(kind)?.iter().map(Account::id).collect();
        let id = accounts.iter().find(|id| account_token(id) == token).cloned().ok_or(UserError::AccountNotFound)?;
        let path = self.paths.settings_file();
        let _lock = duolo_core::store::Store::new(&path).lock()?;
        let mut settings = Settings::load(&path)?;
        // The one in use, as phones see it: a chosen folder that is gone means the first one (`chosen_account`).
        let stored = settings.accounts.get(&kind.0).map_or("", String::as_str);
        let current = accounts.iter().find(|a| *a == stored).or(accounts.first()).cloned().unwrap_or_default();
        if account_token(&current) != previous
            || expected.is_some_and(|v| v != settings.account_version)
            || version.is_empty()
        {
            return Err(UserError::TaskChanged.into());
        }
        settings.accounts.insert(kind.0.clone(), id.clone());
        settings.account_version = version.into();
        settings.save(&path)?;
        self.accounts.chosen = settings.accounts;
        self.accounts.exhausted.remove(&(kind.clone(), id.clone()));
        self.accounts.exhausted_until.remove(&(kind.clone(), id));
        self.accounts.rev += 1;
        self.wake_quota_waits(kind);
        Ok(())
    }

    /// For each account of `kind` in use or run out: how many running agents use it, and when it ran out (Unix
    /// milliseconds), by [`Account::id`].
    pub fn account_states(&mut self, kind: &AgentKind) -> HashMap<String, (u32, Option<u64>)> {
        let mut states: HashMap<String, (u32, Option<u64>)> = HashMap::new();
        let used: Vec<(AgentKey, String)> = self.accounts.used.iter().map(|(key, a)| (*key, a.id())).collect();
        for (key, id) in used {
            if self.plugin_of(key).is_ok_and(|p| p.kind() == *kind) && self.is_running(key) {
                states.entry(id).or_default().0 += 1;
            }
        }
        let now = crate::events::now_millis();
        for ((of, id), at) in &self.accounts.exhausted {
            if of == kind {
                let ago = u64::try_from(at.elapsed().as_millis()).unwrap_or(u64::MAX);
                states.entry(id.clone()).or_default().1 = Some(now.saturating_sub(ago));
            }
        }
        states
    }

    /// The account a running agent started with ([`Account::id`]); None when it isn't running.
    pub fn started_account(&mut self, key: AgentKey) -> Option<String> {
        if !self.is_running(key) {
            return None;
        }
        self.accounts.used.get(&key).map(Account::id)
    }

    /// See [`Accounts::rev`].
    pub fn accounts_rev(&self) -> u64 {
        self.accounts.rev
    }

    pub fn auto_switch_account(&self) -> Option<bool> {
        Some(self.accounts.auto_switch)
    }

    pub fn set_auto_switch_account(&mut self, on: bool) -> Result<()> {
        self.save_account_settings(self.accounts.chosen.clone(), on, self.accounts.fresh_session)
    }

    pub fn fresh_session_on_switch(&self) -> bool {
        self.accounts.fresh_session
    }

    /// 换账号时上下文太大就开新会话；关掉时总是接回原来的会话。
    pub fn set_fresh_session_on_switch(&mut self, on: bool) -> Result<()> {
        self.save_account_settings(self.accounts.chosen.clone(), self.accounts.auto_switch, on)
    }

    /// Saves the chosen accounts and switches, and only once they are saved uses them here and moves
    /// [`Accounts::rev`] on (docs/design/mobile-architecture-rules.md, rule 5): a phone told it worked keeps it
    /// after a restart.
    fn save_account_settings(
        &mut self,
        chosen: BTreeMap<String, String>,
        auto_switch: bool,
        fresh: bool,
    ) -> Result<()> {
        Settings::update(&self.paths.settings_file(), |settings| {
            settings.account_version = uuid::Uuid::new_v4().to_string();
            settings.accounts.clone_from(&chosen);
            settings.auto_switch_account = Some(auto_switch);
            settings.fresh_session_on_switch = Some(fresh);
        })?;
        self.accounts.chosen = chosen;
        self.accounts.auto_switch = auto_switch;
        self.accounts.fresh_session = fresh;
        self.accounts.rev += 1;
        Ok(())
    }

    /// A new account's folder, made and with the conversations linked, to sign in with. Removed with
    /// [`crate::ops::remove_account`] when that fails.
    pub fn new_account_dir(&self, kind: &AgentKind) -> Result<PathBuf> {
        let plugin = self.agents.get(kind)?;
        if plugin.account_env().is_none() {
            return Err(UserError::AccountNotFound.into());
        }
        // 按添加的先后排序。
        let mut millis =
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
        // Two added within the same millisecond are still two.
        while self.own_accounts(kind).join(format!("{millis:015}")).exists() {
            millis += 1;
        }
        let dir = self.own_accounts(kind).join(format!("{millis:015}"));
        plugin.prepare_account(&dir)?;
        Ok(dir)
    }

    /// What removing account `id` needs, taken under the lock: `run` it outside, then [`Engine::account_removed`]
    /// ([`crate::ops::remove_account`]).
    pub(crate) fn account_removal(&self, kind: &AgentKind, id: &str) -> Result<Removal> {
        let dir = PathBuf::from(id);
        let own = !id.is_empty() && dir.parent() == Some(self.own_accounts(kind).as_path());
        Ok(Removal {
            reader: self.account_reader(kind)?,
            kind: kind.clone(),
            id: id.to_string(),
            own: own.then_some(dir),
            keep_in: self.paths.root().join("removed-accounts").join(&kind.0),
        })
    }

    /// Notes that an account is gone. Removing the one new tasks use makes the first one left the new default.
    pub(crate) fn account_removed(&mut self, removed: Removed) -> Result<()> {
        let Removed { kind, id, own, before, after } = removed;
        // Asked now: another may have been chosen while the lock was let go.
        let chosen = before.chosen(self.chosen_account_id(&kind)) == id;
        // First: its folder is gone whether the rest can be saved or not.
        self.accounts.waits.account_removed(&kind, &id);
        let (mut notes, mut order) = (self.accounts.notes.clone(), self.accounts.order.clone());
        if own {
            self.models.forget(&kind, Some(&id));
            notes.entry(kind.0.clone()).or_default().remove(&id);
            order.entry(kind.0.clone()).or_default().retain(|other| *other != id);
        } else {
            notes.entry(kind.0.clone()).or_default().entry(id.clone()).or_default().removed = true;
        }
        self.save_account_notes(notes, order)?;
        if chosen {
            let first = after.accounts.first().map(Account::id).unwrap_or_default();
            let mut all = self.accounts.chosen.clone();
            all.insert(kind.0.clone(), first);
            self.save_account_settings(all, self.accounts.auto_switch, self.accounts.fresh_session)?;
        }
        self.waiting_accounts_are(&kind, &after.accounts);
        Ok(())
    }

    /// Register the exact account used to prepare this start.
    pub(crate) fn use_account(&mut self, key: AgentKey, account: Account) {
        self.accounts.restart_account.take_if(|(task, _)| *task == key.task);
        self.accounts.used.insert(key, account);
        // The environment of its last start: where it keeps its data now is the account's ([`Engine::home_of`]).
        self.launch_env.remove(&key);
        self.accounts.checks.remove(&key);
        // It starts: whatever it waited for is over.
        self.accounts.waits.started(key);
    }

    /// The account the agent's next start uses: a fallback for this one restart, the one chosen for its task, or the
    /// one chosen for its kind of agent.
    pub(crate) fn account_to_use(&self, key: AgentKey) -> Option<Account> {
        let kind = self.plugin_of(key).map(|p| p.kind()).ok()?;
        Some(match &self.accounts.restart_account {
            Some((task, account)) if *task == key.task => account.clone(),
            _ => self.task_account(key).unwrap_or_else(|| self.chosen_account(&kind)),
        })
    }

    /// The account chosen for the agent's task ([`duolo_core::Task::account`]), when it is the task's writer of that
    /// kind and the account is still there.
    pub(crate) fn task_account(&self, key: AgentKey) -> Option<Account> {
        let task = self.state.task(key.task)?;
        let chosen = task.account.as_ref()?;
        let agent = task.agent(key.agent).filter(|a| a.role == AgentRole::Writer && a.kind == chosen.agent)?;
        self.accounts_of(&agent.kind).ok()?.into_iter().find(|a| a.id() == chosen.id)
    }

    /// The account the task's writer starts with next ([`Account::id`]): the one chosen for the task, or for its kind.
    pub fn next_writer_account(&self, task: TaskId) -> Option<String> {
        self.writer_key(task).ok().and_then(|key| self.account_to_use(key)).map(|a| a.id())
    }

    /// Whether `id` is one of the accounts of `agent` (the default writer when None).
    pub fn has_account(&self, agent: Option<&AgentKind>, id: &str) -> bool {
        let kind = agent.cloned().unwrap_or_else(|| self.default_writer());
        self.accounts_of(&kind).is_ok_and(|accounts| accounts.iter().any(|a| a.id() == id))
    }

    /// The account chosen for the task's writer ([`duolo_core::Task::account`]): its folder, when one is.
    pub fn chosen_task_account(&self, task: TaskId) -> Option<String> {
        let task = self.state.task(task)?;
        let chosen = task.account.as_ref()?;
        task.agent_with_role(AgentRole::Writer).filter(|w| w.kind == chosen.agent).map(|_| chosen.id.clone())
    }

    /// Chooses the account the task's writer uses (`id`, [`Account::id`]; None: the one chosen for its kind, switching
    /// when one runs out). From its next start, or now when `restart` (stopping what it is doing and going on with
    /// the new account).
    pub fn set_task_account(&mut self, task: TaskId, id: Option<&str>, restart: bool) -> Result<()> {
        let key = self.writer_key(task)?;
        let kind = self.plugin_of(key)?.kind();
        if let Some(id) = id {
            if !self.accounts_of(&kind)?.iter().any(|a| a.id() == id) {
                return Err(UserError::AccountNotFound.into());
            }
        }
        let account = id.map(|id| duolo_core::TaskAccount { agent: kind.clone(), id: id.to_string() });
        self.update(|state| {
            state.task_mut(task).ok_or(UserError::TaskNotFound)?.account = account.clone();
            Ok(())
        })?;
        let waiting = self.accounts.waits.busy(key) || self.restart_failed(task).is_some();
        if restart && (waiting || self.is_running(key)) {
            self.restart_now(key)?;
        } else {
            // Its next start is when the wait ends: now, with the account just chosen.
            self.wake_quota_wait(key);
        }
        Ok(())
    }

    /// 这个 Agent 用的账号：启动过的是启动时定下的，没启动过的是下次启动会用的。
    pub(crate) fn account_of(&self, key: AgentKey, kind: &AgentKind) -> Account {
        self.accounts.used.get(&key).cloned().unwrap_or_else(|| self.chosen_account(kind))
    }

    /// The account this agent started with, or is being started with.
    pub(crate) fn used_account(&self, key: AgentKey) -> Account {
        self.accounts.used.get(&key).cloned().unwrap_or_else(Account::default_account)
    }

    /// Where the agent keeps its data, with the environment it was started with (terminal or chat mode, kept at
    /// the launch). Before its first start: its declared variables, those the user set for this kind of agent in
    /// the settings (e.g. Qwen Code's QWEN_RUNTIME_DIR), then its account.
    pub(crate) fn home_of(&self, key: AgentKey) -> Home {
        if let Some(env) = self.launch_env.get(&key) {
            return self.live.home.with_vars(env.iter().cloned());
        }
        self.start_home(key, self.accounts.used.get(&key))
    }

    /// The environment for a prospective start, independent of any previous launch.
    pub(crate) fn start_home(&self, key: AgentKey, account: Option<&Account>) -> Home {
        let Ok(plugin) = self.plugin_of(key) else { return self.live.home.clone() };
        let home = self.live.home.with_vars(plugin.start_env().into_iter().chain(self.launch_prefs(key).env));
        match account {
            Some(account) => plugin.home_for(&home, account),
            None => home,
        }
    }

    pub fn take_quota_limits(&mut self) -> Vec<(String, String)> {
        std::mem::take(&mut self.accounts.reported_limits)
    }

    /// Record structured limit errors even when automatic account switching is off. Whether `error` was running out
    /// of usage, said by switching accounts or waiting.
    pub(crate) fn agent_failed(&mut self, key: AgentKey, error: &str) -> bool {
        let Ok(plugin) = self.plugin_of(key) else { return false };
        if !plugin.is_limit_error(error) {
            return false;
        }
        let kind = plugin.kind();
        self.out_of_usage(key, &kind, None);
        true
    }

    /// A turn of `key` on `model` failed without saying why: when its agent's usage can tell, the host reads it.
    pub(crate) fn turn_failed(&mut self, key: AgentKey, model: String) {
        let Ok(plugin) = self.plugin_of(key) else { return };
        if !plugin.checks_usage() || self.accounts.waits.busy(key) {
            return;
        }
        let kind = plugin.kind();
        let Some(account) = self.accounts.used.get(&key).cloned() else { return };
        self.accounts.last_check += 1;
        let check = LimitCheck { key, kind, account, model, seq: self.accounts.last_check };
        self.accounts.checks.insert(key, check);
    }

    /// The failed turns whose account's usage is still to be read, outside the engine's lock.
    pub fn limit_checks(&self) -> Vec<LimitCheck> {
        self.accounts.checks.values().cloned().collect()
    }

    /// The host read the usage for `check`: `ran_out` with when it is back (Unix seconds, when known), or None when
    /// it wasn't used up (or can't be read). Nothing happens when the agent started again meanwhile, or another turn
    /// failed: that one is read by itself.
    pub fn limit_checked(&mut self, check: &LimitCheck, ran_out: Option<Option<u64>>) {
        let key = check.key;
        if self.accounts.checks.get(&key).is_none_or(|now| now.seq != check.seq) {
            return;
        }
        self.accounts.checks.remove(&key);
        let Some(until) = ran_out.filter(|_| self.is_running(key)) else { return };
        self.out_of_usage(key, &check.kind, until);
        self.accounts.waits.of_model(key, &check.model);
    }

    /// The account `key` runs with ran out: another one goes on, or it waits. `back`: when it is back (Unix seconds),
    /// when that was just read.
    fn out_of_usage(&mut self, key: AgentKey, kind: &AgentKind, back: Option<u64>) {
        let kind = kind.clone();
        let used = self.accounts.used.get(&key).map(Account::id).unwrap_or_default();
        // Reported again while it already waits (or is being restarted).
        if self.accounts.waits.busy(key) {
            return;
        }
        // An account chosen for the task: only that one, so it waits rather than using up the others. Chosen while it
        // ran with another, it goes on with the task's own, leaving the one chosen for its kind as it is.
        if let Some(account) = self.task_account(key) {
            self.note_limit(&kind, &used);
            self.accounts.exhausted.insert((kind.clone(), used.clone()), Instant::now());
            self.accounts.exhausted_until.remove(&(kind.clone(), used.clone()));
            if let Some(back) = back {
                self.note_exhausted_until(&kind, &used, back);
            }
            if account.id() == used {
                self.wait_for_quota(key, &kind, &used, Some(account), back);
            } else {
                self.restart_after_limit(key, &used);
            }
            return;
        }
        let next = self.ran_out(&kind, &used);
        if let Some(back) = back {
            self.note_exhausted_until(&kind, &used, back);
        }
        let Some((next, saved)) = next else {
            self.wait_for_quota(key, &kind, &used, None, back);
            return;
        };
        if !saved {
            // Keep the previous selection until a switch can be saved.
            self.accounts.restart_account = Some((key.task, next));
        }
        self.restart_after_limit(key, &used);
        self.accounts.restart_account = None;
    }

    /// Account `used` of `kind` ran out (a session's or a review's): noted for the quota observers, and, while
    /// switching automatically, the account to go on with — the chosen one when something else already moved on
    /// from `used`, otherwise the next one that hasn't run out lately, chosen from now on (`saved`: false when that
    /// couldn't be saved). None when switching is off or every account ran out lately.
    pub(crate) fn ran_out(&mut self, kind: &AgentKind, used: &str) -> Option<(Account, bool)> {
        self.note_limit(kind, used);
        if !self.accounts.auto_switch {
            return None;
        }
        self.accounts.exhausted.insert((kind.clone(), used.to_string()), Instant::now());
        // What was read of it before is old now; the host reads when it is back again.
        self.accounts.exhausted_until.remove(&(kind.clone(), used.to_string()));
        let now = duolo_core::text::now_secs();
        let exhausted_for = |a: &Account| {
            let key = (kind.clone(), a.id());
            match self.accounts.exhausted_until.get(&key) {
                Some(&until) if until > now => Some(Duration::ZERO),
                Some(_) => None,
                None => self.accounts.exhausted.get(&key).map(Instant::elapsed),
            }
        };
        let chosen = self.chosen_account(kind);
        if chosen.id() != used && !self.account_note(kind, &chosen.id()).paused {
            // Something else already moved on, unless to an account that has run out too.
            if exhausted_for(&chosen).is_none_or(|elapsed| elapsed >= Duration::from_secs(3600)) {
                return Some((chosen, true));
            }
        }
        let paused = |a: &Account| a.id() != used && self.account_note(kind, &a.id()).paused;
        let mut accounts = self.ordered_accounts(kind).ok()?;
        accounts.retain(|a| !paused(a));
        let next = next_account(&accounts, used, &exhausted_for)?;
        let mut chosen = self.accounts.chosen.clone();
        chosen.insert(kind.0.clone(), next.id());
        let saved = match self.save_account_settings(chosen, true, self.accounts.fresh_session) {
            Ok(()) => true,
            Err(err) => {
                eprintln!("cannot save the switched account: {err:#}");
                false
            }
        };
        Some((next, saved))
    }

    /// Account `used` of `kind` ran out: noted for the quota observers.
    fn note_limit(&mut self, kind: &AgentKind, used: &str) {
        let limit = (kind.0.clone(), used.to_string());
        if self.accounts.reported_limits.len() < 256 && !self.accounts.reported_limits.contains(&limit) {
            self.accounts.reported_limits.push(limit);
        }
    }

    /// Stops the agent whose account `from` ran out and starts it again with the account it uses now: in a new session
    /// when its context is large, otherwise the same one, told to go on. Said in the task
    /// ([`duolo_core::EventKind::AccountSwitched`]); a start that fails is tried once more ([`Engine::retry_restarts`]).
    pub(crate) fn restart_after_limit(&mut self, key: AgentKey, from: &str) {
        // The account it starts with: a fallback for this restart is gone after the first try.
        let target = self.account_to_use(key);
        // Told what to do by a handoff then.
        let left = self.leaves_session(key);
        let large = if self.accounts.fresh_session && !left { self.large_context(key) } else { None };
        if let Some(context) = large {
            match self.fresh_session(key, context) {
                Ok(next) => {
                    if self.is_running(next) {
                        let to = self.accounts.used.get(&next).map(Account::id).unwrap_or_default();
                        self.switched(next, from, &to, Went::Fresh, true);
                    } else {
                        self.accounts.waits.retry_later(next, from, Went::Fresh, target);
                    }
                    return;
                }
                Err(err) => eprintln!("fresh session after switching accounts: {err:#}"),
            }
        }
        self.preserve_unsent(key);
        self.stop_agent(key);
        let to = self.account_to_use(key).map(|a| a.id()).unwrap_or_default();
        if self.spawn(key, false).is_ok() {
            if !left {
                self.queue_message(key, crate::quota_wait::continue_message(from, &to, true));
            }
            self.switched(key, from, &to, Went::leaving(left), true);
        } else {
            self.accounts.waits.retry_later(key, from, Went::leaving(left), target);
        }
    }

    pub(crate) fn leaves_session(&self, key: AgentKey) -> bool {
        self.account_to_use(key).is_some_and(|account| self.leaves_for(key, &account))
    }

    fn leaves_for(&self, key: AgentKey, account: &Account) -> bool {
        let Some(agent) = self.state.task(key.task).and_then(|t| t.agent(key.agent)) else { return false };
        let Ok(plugin) = self.plugin_of(key) else { return false };
        if !agent.launched || !plugin.sessions_apart() {
            return false;
        }
        match &agent.session_account {
            Some(had) => account.id() != *had,
            // Not noted: from before Duolo knew several accounts for this agent, or from a version of the agent that
            // kept every account's conversations with the default one's, whichever it ran as (it may have been updated
            // since). Either way it is in the default account.
            None => plugin.own_sessions() && !account.id().is_empty(),
        }
    }

    /// Prepare a new conversation for an account that cannot resume the old one. The previous conversation must
    /// remain resumable if the agent cannot start.
    pub(crate) fn session_change(&self, key: AgentKey, fresh: bool, account: &Account) -> SessionChange {
        let Some(task) = self.state.task(key.task) else { return SessionChange::default() };
        let Some(agent) = task.agent(key.agent) else { return SessionChange::default() };
        if !self.plugin_of(key).is_ok_and(|p| p.sessions_apart()) {
            return SessionChange::default();
        }
        let left = !fresh && self.leaves_for(key, account);
        let id = account.id();
        let mut change = SessionChange {
            account: (agent.session_account.as_ref() != Some(&id)).then_some(id),
            leave: left,
            handoff: None,
        };
        if !left {
            return change;
        }
        let handoff = (agent.role == AgentRole::Writer && !self.is_bot(key.task))
            .then(|| self.handoff_text(task, &format!("{}. {APART_INTRO}", crate::handoff::FRESH_INTRO)))
            .flatten()
            .map(|text| self.deliver_handoff(key.task, text));
        let request = agent.resume_note.as_deref().and_then(crate::handoff::passed_request);
        change.handoff = crate::switch::with_request(handoff, request.unwrap_or_default());
        change
    }

    /// 写代码的 Agent 的会话上下文到了窗口的 [`FRESH_SESSION_PERCENT`] 时，它有多大；不是写代码的（审阅者、
    /// Duolo Bot）、读不出来、不够大时为 None。只读会话文件的末尾，很快。
    fn large_context(&self, key: AgentKey) -> Option<Context> {
        if self.is_bot(key.task) {
            return None;
        }
        let task = self.state.task(key.task)?;
        let agent = task.agent(key.agent).filter(|a| a.role == AgentRole::Writer)?;
        let session = agent.session.as_deref()?;
        let context = self.plugin_of(key).ok()?.context(task.folder(), &self.home_of(key), session)?;
        large_enough(context).then_some(context)
    }
}

/// 上下文到了窗口的 [`FRESH_SESSION_PERCENT`]。
fn large_enough(context: Context) -> bool {
    context
        .window
        .is_some_and(|window| context.tokens.saturating_mul(100) >= window.saturating_mul(FRESH_SESSION_PERCENT))
}

/// The account to switch to when `used` ran out: the next ones in order, skipping accounts that ran out within
/// the last hour. `used` may have been removed since it started: then from the first on.
fn next_account(
    accounts: &[Account],
    used: &str,
    exhausted_for: &dyn Fn(&Account) -> Option<Duration>,
) -> Option<Account> {
    let start = accounts.iter().position(|a| a.id() == used).map_or(0, |at| at + 1);
    (0..accounts.len())
        .map(|i| &accounts[(start + i) % accounts.len()])
        .filter(|a| a.id() != used)
        .find(|a| exhausted_for(a).is_none_or(|elapsed| elapsed >= Duration::from_secs(3600)))
        .cloned()
}

/// What phones call an account: a hash of its folder, so the folder (and the user name in its path) stays on this
/// computer. Empty for the default account.
pub fn account_token(id: &str) -> String {
    use sha2::{Digest, Sha256};
    if id.is_empty() {
        return String::new();
    }
    Sha256::digest(id.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// 一个账号登录了没有、登录的是谁。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AccountStatus {
    /// 不知道（插件没有查登录的命令、查不出来）时为 None。
    pub signed_in: Option<bool>,
    /// Who it is, an email or a user name: as the sign-in check prints it, or from its sign-in file.
    pub email: Option<String>,
}

/// 查一个账号的登录状态。要一小会儿，不要拿着引擎的锁调用。
pub fn account_status(agents: &Registry, kind: &AgentKind, account: &Account) -> AccountStatus {
    if agents.get(kind).is_ok_and(|p| p.uses_own_provider(account)) {
        return AccountStatus { signed_in: Some(true), email: None };
    }
    let Ok(plugin) = agents.get(kind) else { return AccountStatus::default() };
    let Some(status) = plugin.account_status_of(account) else {
        let (signed_in, email) = plugin.login_on_file(account);
        return AccountStatus { signed_in, email };
    };
    // Its sign-in check can't run without its command: nothing on this computer can use the account yet.
    if !plugin.is_installed() {
        return AccountStatus { signed_in: Some(false), email: None };
    }
    let status = OneShot { env_remove: agents.env_remove(), ..status };
    let Some(run) = Prompted::new(&status, None) else { return AccountStatus::default() };
    let Ok((exit, out)) = output_within(run, std::time::Duration::from_secs(10)) else {
        return AccountStatus::default();
    };
    let email = if exit.success() { email_in(&out) } else { None };
    AccountStatus { signed_in: Some(exit.success()), email }
}

/// Who a sign-in check says it is: the `email` of its JSON, or the address in its text ("Signed in as a@b.c (…)").
fn email_in(out: &str) -> Option<String> {
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(out.trim()) {
        return json["email"].as_str().filter(|e| !e.is_empty()).map(str::to_string);
    }
    out.split_whitespace()
        .map(|word| word.trim_matches(|c: char| !c.is_alphanumeric()))
        .find(|word| word.split_once('@').is_some_and(|(name, host)| !name.is_empty() && host.contains('.')))
        .map(str::to_string)
}

#[cfg(test)]
impl Engine {
    /// The steps of [`crate::ops::remove_account`], for a test that holds the engine itself.
    pub(crate) fn remove_account(&mut self, kind: &AgentKind, id: &str) -> Result<()> {
        let removed = self.account_removal(kind, id)?.run()?;
        self.account_removed(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use duolo_agent::AccountSource;

    #[test]
    fn a_sign_in_check_says_who_it_is() {
        assert_eq!(email_in("{\"email\": \"a@b.com\"}\n").as_deref(), Some("a@b.com"));
        assert_eq!(email_in("Signed in as a.b+c@d.com (Google OAuth).\n").as_deref(), Some("a.b+c@d.com"));
        assert_eq!(email_in("Logged in using ChatGPT\n"), None);
        assert_eq!(email_in("{\"loggedIn\": true}"), None);
    }

    #[test]
    fn an_agent_whose_command_is_missing_is_not_signed_in() {
        let config: duolo_core::Config =
            toml::from_str("[agents.claude]\ncommand = \"duolo-test-missing-claude\"\n").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let (agents, _) = Registry::load(&config, dir.path());
        let kind = AgentKind("claude".into());
        let status = account_status(&agents, &kind, &Account::default_account());
        assert_eq!(status, AccountStatus { signed_in: Some(false), email: None });
        let unknown = account_status(&agents, &AgentKind("opencode".into()), &Account::default_account());
        assert_eq!(unknown.signed_in, None, "without a sign-in check it stays unknown");
    }

    /// A variable the user set for this kind of agent in the settings (Qwen Code's QWEN_RUNTIME_DIR) is part of
    /// where its sessions are looked for, as it is of the environment it starts with.
    #[test]
    fn the_agents_own_variables_move_its_data() {
        let (dir, mut engine, project) = crate::engine::tests::engine_with_repo();
        let settings = r#"{"permission": "own", "agent_env": {"qwen": {"QWEN_RUNTIME_DIR": "/runtime/qwen"}}}"#;
        std::fs::write(dir.path().join("home/settings.json"), settings).unwrap();
        let opts = crate::TaskOptions { writer: Some(AgentKind("qwen".into())), ..Default::default() };
        let task = engine.create_task_with(&project, "x", &opts).unwrap();
        let key = engine.writer_key(task).unwrap();
        // The user's own home, as outside tests (tests use a folder of their own, which no variable moves).
        engine.live.home = Home::User;
        let Home::With(vars) = engine.home_of(key) else { panic!("{:?}", engine.home_of(key)) };
        let runtime = vars.iter().rev().find(|(k, _)| k == "QWEN_RUNTIME_DIR").map(|(_, v)| v.clone());
        assert_eq!(runtime.as_deref(), Some(std::ffi::OsStr::new("/runtime/qwen")));
    }

    /// Once started, where an agent keeps its data follows the environment it was started with, not the
    /// settings changed since.
    #[test]
    fn a_started_agent_keeps_the_environment_it_was_started_with() {
        let (dir, mut engine, project) = crate::engine::tests::engine_with_repo();
        // The agent's home and config folders are the test's own: with the user's home in use, starting it
        // trusts the task's folder in its config file, which must not be the real one.
        let agent_home = dir.path().join("agent-home");
        std::fs::create_dir_all(&agent_home).unwrap();
        std::fs::write(agent_home.join(".claude.json"), "{}").unwrap();
        let own = serde_json::to_string(&agent_home.display().to_string()).unwrap();
        let settings = |value: &str| {
            let text = format!(
                r#"{{"permission": "own", "agent_env": {{"claude": {{"X_DATA": "{value}", "HOME": {own},
                    "USERPROFILE": {own}, "CLAUDE_CONFIG_DIR": {own}}}}}}}"#
            );
            std::fs::write(dir.path().join("home/settings.json"), text).unwrap();
        };
        settings("/started/with");
        let task = engine.create_task(&project, "x").unwrap();
        let key = engine.writer_key(task).unwrap();
        engine.live.home = Home::User;
        engine.start_agent(key).unwrap();
        settings("/changed/later");
        let value = engine.home_of(key).vars().into_iter().rev().find(|(k, _)| k == "X_DATA").map(|(_, v)| v);
        assert_eq!(value.as_deref(), Some("/started/with"));
        let config = std::fs::read_to_string(agent_home.join(".claude.json")).unwrap();
        assert!(config.contains("hasTrustDialogAccepted"), "trusted in the test's own config: {config}");
        engine.shutdown();
    }

    #[test]
    fn fresh_session_from_15_percent_of_the_window() {
        let context = |tokens, window| Context { tokens, window };
        assert!(large_enough(context(30_000, Some(200_000))));
        assert!(!large_enough(context(29_999, Some(200_000))));
        assert!(large_enough(context(40_000, Some(258_400))));
        assert!(!large_enough(context(1_000_000, None)), "不知道窗口多大时接回原会话");
    }

    #[test]
    fn rotation_skips_recently_exhausted_accounts_and_wraps() {
        let accounts: Vec<_> =
            ["a", "b", "c"].map(|id| Account { dir: Some(id.into()), source: AccountSource::Duolo }).into();
        assert_eq!(
            next_account(&accounts, "a", &|a| (a.id() == "b").then_some(Duration::ZERO)),
            Some(accounts[2].clone())
        );
        assert_eq!(next_account(&accounts, "c", &|_| Some(Duration::from_secs(3600))), Some(accounts[0].clone()));
        assert_eq!(next_account(&accounts, "c", &|_| Some(Duration::ZERO)), None);
        assert_eq!(next_account(&accounts[..1], "a", &|_| None), None);
        assert_eq!(next_account(&accounts, "removed", &|_| None), Some(accounts[0].clone()));
    }

    #[test]
    fn review_count_scans() {
        use crate::held::lock;
        use std::sync::Mutex;

        let (dir, mut engine, _) = crate::engine::tests::engine_with_repo();
        engine.set_agent_home(dir.path().join("user-home"));
        let kind = AgentKind("claude".into());
        let folders = engine.own_accounts(&kind);
        for n in 1..=3 {
            std::fs::create_dir_all(folders.join(n.to_string())).unwrap();
        }
        let last = folders.join("3").display().to_string();
        engine.order_accounts(&kind, vec![last.clone()]).unwrap();
        let engine = Mutex::new(engine);
        let before = crate::held::slow_calls();
        let reader = lock(&engine).account_reader(&kind).unwrap();
        let list = reader.read();
        // A second scan would see only the default account. All numbers and usage targets must be from the first.
        std::fs::rename(&folders, dir.path().join("away")).unwrap();
        let targets = reader.usage_targets(&list);
        let engine = lock(&engine);
        assert_eq!(list.chosen(engine.chosen_account_id(&kind)), "");
        assert_eq!(list.accounts.iter().map(|a| list.number(&a.id())).collect::<Vec<_>>(), [3, 0, 1, 2]);
        assert_eq!(targets.len(), 4);
        assert_eq!(targets[0].account_id(), last);
        drop(engine);
        assert_eq!(crate::held::slow_calls(), before);
    }

    #[cfg(unix)]
    #[test]
    fn reopening_repairs_missing_shared_directories_without_replacing_private_sessions() {
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        let paths = duolo_core::Paths::at(dir.path());
        let plugin = paths.agents().join("toy");
        let default = dir.path().join("default");
        let root = dir.path().join("accounts/toy");
        fs::create_dir_all(&plugin).unwrap();
        fs::write(
            plugin.join("agent.toml"),
            format!(
                "schema = 1\nid = 'toy'\nname = 'Toy'\ncommand = 'toy'\n[account]\nhome_env = 'DUOLO_TOY_HOME'\nhome = {:?}\nshare = ['sessions/', 'settings.json']\n",
                default.display().to_string()
            ),
        )
        .unwrap();
        fs::create_dir_all(root.join("1")).unwrap();
        fs::create_dir_all(root.join("2/sessions")).unwrap();
        fs::write(root.join("2/sessions/private"), "keep").unwrap();
        fs::create_dir_all(&default).unwrap();
        fs::write(default.join("settings.json"), "{}").unwrap();
        drop(Engine::open(paths.clone()).unwrap());
        assert_eq!(fs::read_link(root.join("1/sessions")).unwrap(), default.join("sessions"));
        fs::write(default.join("sessions/later"), "shared").unwrap();
        drop(Engine::open(paths).unwrap());
        assert_eq!(fs::read_to_string(root.join("1/sessions/later")).unwrap(), "shared");
        assert_eq!(fs::read_to_string(root.join("2/sessions/private")).unwrap(), "keep");
        assert!(!root.join("1/settings.json").exists());
    }

    #[test]
    fn skip_paused_chosen() {
        let (_dir, mut engine, _) = crate::engine::tests::engine_with_repo();
        let kind = AgentKind("claude".into());
        let b = engine.new_account_dir(&kind).unwrap().display().to_string();
        let c = engine.new_account_dir(&kind).unwrap().display().to_string();
        engine.choose_account(&kind, &b).unwrap();
        engine.pause_account(&kind, &b, true).unwrap();
        assert_eq!(engine.ran_out(&kind, "").unwrap().0.id(), c);
    }

    #[test]
    fn removing_local_account_keeps_session_data() {
        let (dir, mut engine, _) = crate::engine::tests::engine_with_repo();
        let kind = AgentKind("opencode".into());
        let account = dir.path().join("home/accounts/opencode/123");
        let data = account.join("opencode");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("opencode.db"), b"session").unwrap();
        std::fs::write(data.join("opencode.db-wal"), b"pending").unwrap();
        engine.remove_account(&kind, &account.display().to_string()).unwrap();
        assert!(!account.exists());
        assert_eq!(engine.accounts_of(&kind).unwrap(), [Account::default_account()]);
        let saved = dir.path().join("home/removed-accounts/opencode");
        let backup = std::fs::read_dir(saved).unwrap().next().unwrap().unwrap().path().join("opencode");
        assert_eq!(std::fs::read(backup.join("opencode.db")).unwrap(), b"session");
        assert_eq!(std::fs::read(backup.join("opencode.db-wal")).unwrap(), b"pending");
    }

    /// The folder is put away without the engine: what the user chose meanwhile stays chosen.
    #[test]
    fn a_choice_made_while_an_account_is_removed_stays() {
        let (_dir, mut engine, _) = crate::engine::tests::engine_with_repo();
        let claude = AgentKind("claude".into());
        let add = || engine.new_account_dir(&claude).unwrap().display().to_string();
        let (a, b, c) = (add(), add(), add());
        engine.choose_account(&claude, &a).unwrap();
        let removed = engine.account_removal(&claude, &a).unwrap().run().unwrap();
        assert_eq!(engine.chosen_account(&claude).id(), "", "its folder is gone: the first one left");
        engine.choose_account(&claude, &c).unwrap();
        engine.account_removed(removed).unwrap();
        assert_eq!(engine.chosen_account_id(&claude), c);
        // Still chosen: the first one left takes over.
        engine.remove_account(&claude, &c).unwrap();
        assert_eq!(engine.chosen_account_id(&claude), "");
        assert!(engine.has_account(Some(&claude), &b));
    }

    /// Added while the default account had no conversations yet, and the link to them made too late or by hand undone:
    /// what the account holds itself isn't deleted with it.
    #[cfg(unix)]
    #[test]
    fn removing_an_account_keeps_conversations_only_it_has() {
        let (dir, mut engine, _) = crate::engine::tests::engine_with_repo();
        let kind = AgentKind("copilot".into());
        let accounts = dir.path().join("home/accounts/copilot");
        let (own, linked) = (accounts.join("1"), accounts.join("2"));
        std::fs::create_dir_all(own.join("session-state/s1")).unwrap();
        std::fs::create_dir_all(&linked).unwrap();
        std::os::unix::fs::symlink(dir.path(), linked.join("session-state")).unwrap();
        for account in [&own, &linked] {
            engine.remove_account(&kind, &account.display().to_string()).unwrap();
            assert!(!account.exists());
        }
        let saved: Vec<_> = std::fs::read_dir(dir.path().join("home/removed-accounts/copilot")).unwrap().collect();
        assert_eq!(saved.len(), 1, "the one with only links is deleted");
        assert!(saved[0].as_ref().unwrap().path().join("session-state/s1").is_dir());
    }

    /// The user's order is the one accounts are switched in, without the paused ones; a removed one leaves nothing.
    #[test]
    fn switching_follows_the_users_order_and_skips_paused_accounts() {
        let (dir, mut engine, _) = crate::engine::tests::engine_with_repo();
        let claude = AgentKind("claude".into());
        engine.set_auto_switch_account(true).unwrap();
        let add = || engine.new_account_dir(&claude).unwrap().display().to_string();
        let (a, b, c) = (add(), add(), add());
        engine.order_accounts(&claude, vec![c.clone(), String::new(), "/gone".into(), b.clone()]).unwrap();
        let ids = |engine: &Engine| -> Vec<String> {
            engine.ordered_accounts(&claude).unwrap().iter().map(Account::id).collect()
        };
        assert_eq!(ids(&engine), [c.clone(), String::new(), b.clone(), a.clone()], "one not in it is last");
        assert_eq!(engine.accounts_of(&claude).unwrap()[1].id(), a, "their numbers stay");

        engine.pause_account(&claude, &b, true).unwrap();
        engine.rename_account(&claude, &b, "  Work\n team ").unwrap();
        assert_eq!(
            engine.account_note(&claude, &b),
            AccountNote { name: "Work team".into(), paused: true, ..Default::default() }
        );
        let first = Account::default_account().id();
        assert_eq!(engine.ran_out(&claude, &first).map(|(next, _)| next.id()), Some(a.clone()), "not the paused one");
        let waits = engine.accounts_to_wait_for(&claude, &first);
        assert!(waits.iter().all(|account| account.id() != b) && waits.len() == 3);
        // Kept, and gone with the account.
        let file = dir.path().join("home/settings.json");
        assert_eq!(Settings::load(&file).unwrap().account_notes["claude"][&b].name, "Work team");
        engine.remove_account(&claude, &b).unwrap();
        let saved = Settings::load(&file).unwrap();
        assert!(saved.account_notes.is_empty() || saved.account_notes["claude"].is_empty());
        assert!(!saved.account_order["claude"].contains(&b));
        assert!(engine.rename_account(&claude, "/gone", "x").is_err());
    }

    /// Any account can be the one new tasks use, and then this computer's own sign-in can be taken off the list: its
    /// folder is left alone, and it can be brought back.
    #[test]
    fn this_computers_sign_in_can_be_removed_and_brought_back() {
        let (dir, mut engine, _) = crate::engine::tests::engine_with_repo();
        let claude = AgentKind("claude".into());
        let own = Account::default_account().id();
        assert!(engine.remove_account(&claude, &own).is_err(), "the only one stays");
        let added = engine.new_account_dir(&claude).unwrap().display().to_string();
        let ids =
            |engine: &Engine| -> Vec<String> { engine.accounts_of(&claude).unwrap().iter().map(Account::id).collect() };
        engine.choose_account(&claude, &added).unwrap();
        engine.remove_account(&claude, &own).unwrap();
        assert_eq!(engine.account_reader(&claude).unwrap().read().number(&added), 1, "its number stays");
        assert_eq!((ids(&engine), engine.account_reader(&claude).unwrap().removed_count()), (vec![added.clone()], 1));
        assert_eq!(engine.chosen_accounts().read()[&claude].id(), added);
        assert!(engine.choose_account(&claude, &own).is_err() && !engine.has_account(Some(&claude), &own));
        assert_eq!(engine.ran_out(&claude, &added), None, "never switched to");
        assert!(engine.remove_account(&claude, "/gone").is_err());
        // Kept over a restart.
        let saved = Settings::load(&dir.path().join("home/settings.json")).unwrap();
        assert!(saved.account_notes["claude"][&own].removed);
        engine.restore_accounts(&claude).unwrap();
        assert_eq!(
            (ids(&engine), engine.account_reader(&claude).unwrap().removed_count()),
            (vec![own.clone(), added.clone()], 0)
        );
        assert_eq!(engine.chosen_account(&claude).id(), added, "bringing it back doesn't choose it");
        // Removing the one in use goes to the first one left, never to a removed one.
        let third = engine.new_account_dir(&claude).unwrap().display().to_string();
        engine.remove_account(&claude, &own).unwrap();
        engine.remove_account(&claude, &added).unwrap();
        assert_eq!(engine.chosen_account(&claude).id(), third);
        assert_eq!(engine.chosen_account_id(&claude), third);
    }

    /// An account whose limit was reset is switched back to when the next one runs out, within the hour.
    #[test]
    fn a_reset_account_is_switched_to_again() {
        let (_dir, mut engine, _) = crate::engine::tests::engine_with_repo();
        let claude = AgentKind("claude".into());
        engine.set_auto_switch_account(true).unwrap();
        let first = Account::default_account().id();
        let second = engine.new_account_dir(&claude).unwrap().display().to_string();
        assert_eq!(engine.ran_out(&claude, &first).map(|(a, _)| a.id()), Some(second.clone()));
        engine.limit_reset(&claude, &first);
        assert_eq!(engine.ran_out(&claude, &second).map(|(a, _)| a.id()), Some(first));
    }

    /// A switch that can't be saved isn't used either, and says so: a phone isn't told it worked only for it to be
    /// gone after a restart.
    #[test]
    fn a_setting_counts_only_once_saved() {
        let (dir, mut engine, _) = crate::engine::tests::engine_with_repo();
        let rev = engine.accounts_rev();
        engine.set_auto_switch_account(false).unwrap();
        assert_eq!((engine.auto_switch_account(), engine.accounts_rev()), (Some(false), rev + 1));
        assert_eq!(Settings::load(&dir.path().join("home/settings.json")).unwrap().auto_switch_account, Some(false));

        let file = dir.path().join("home/settings.json");
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert!(engine.set_auto_switch_account(true).is_err());
        assert!(engine.set_fresh_session_on_switch(false).is_err());
        assert_eq!((engine.auto_switch_account(), engine.accounts_rev()), (Some(false), rev + 1));
        assert!(engine.fresh_session_on_switch());
    }

    /// The chosen account's folder went away: phones see the default one in use, and switching from it works.
    #[test]
    fn a_gone_chosen_account_is_switched_from_as_the_default() {
        let (_dir, mut engine, _) = crate::engine::tests::engine_with_repo();
        let claude = AgentKind("claude".into());
        let added = engine.new_account_dir(&claude).unwrap();
        let other = engine.new_account_dir(&claude).unwrap();
        engine.choose_account(&claude, &added.display().to_string()).unwrap();
        std::fs::remove_dir_all(&added).unwrap();
        let shown = engine.chosen_account(&claude).id();
        assert_eq!(shown, Account::default_account().id());
        let to = account_token(&other.display().to_string());
        engine.change_account(&claude, &to, &account_token(&shown), "v1", None).unwrap();
        assert_eq!(engine.chosen_account(&claude).id(), other.display().to_string());
    }
}
