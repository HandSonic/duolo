//! Agents that go on while Duolo is closed (docs/design/agents-outlive-app.md): a holder (`duolo_pty::holder`) runs
//! the programs in terminals for this process, which leaves them there when it quits, and the next one picks them up.
//! Without a holder (Windows, or one that didn't start) terminals are this process's own and end with it.
//!
//! What is slow (starting a holder, connecting to terminals) is done without the engine's lock.

use std::collections::VecDeque;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use duolo_agent::Entry;
use duolo_core::tools::{PORT_ENV, SESSION_ENV};
use duolo_core::{AgentKey, EventKind, Speaker, TaskEvent, TaskId, UserError};
#[cfg(unix)]
use duolo_pty::holder::{Holder, Kept};
use duolo_pty::{Rules, Session, SessionSpec};
use serde::{Deserialize, Serialize};

use crate::held::lock;
use crate::live::StartPrompt;
use crate::Engine;

#[cfg(unix)]
pub use duolo_pty::holder::{run as run_holder, HOLD_ARG};

/// What is recorded of an agent's conversation trails what it wrote by up to this long: that much from before Duolo
/// went is read again, and what was recorded is told apart ([`CatchUp`]).
const TRAILS: Duration = Duration::from_secs(15);
/// How long an agent's first entries are compared with what was recorded.
const CATCH_UP: Duration = Duration::from_secs(60);

/// Goes with a terminal, for the Duolo that picks it up. Only added to: a later version reads it.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Label {
    task: TaskId,
    agent: u32,
    /// The account it runs with.
    #[serde(default)]
    account: Option<String>,
    /// [`Engine::launch_env`]: where it keeps its data, and its token for the plugins' tools.
    #[serde(default)]
    env: Vec<(String, String)>,
}

impl Label {
    fn key(&self) -> AgentKey {
        AgentKey { task: self.task, agent: self.agent }
    }

    fn var(&self, name: &str) -> Option<&str> {
        self.env.iter().find(|(n, _)| n == name).map(|(_, value)| value.as_str())
    }
}

/// What was recorded of an agent shortly before Duolo went, not to be recorded again as its transcript is read from
/// about then.
#[derive(Debug)]
pub(crate) struct CatchUp {
    recorded: VecDeque<EventKind>,
    until: Instant,
}

impl CatchUp {
    fn new(events: Vec<TaskEvent>, agent: u32, since: SystemTime) -> Self {
        let since = since.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        let recent = events.into_iter().filter(|e| u128::from(e.at) >= since).map(|e| e.kind);
        let recorded = recent.filter(|kind| match kind {
            EventKind::Message { agent: by, .. }
            | EventKind::Tool { agent: by, .. }
            | EventKind::Notice { agent: by, .. } => *by == agent,
            _ => false,
        });
        Self { recorded: recorded.collect(), until: Instant::now() + CATCH_UP }
    }

    pub(crate) fn is_over(&self) -> bool {
        self.recorded.is_empty() || Instant::now() > self.until
    }

    /// Whether `entry` was recorded. They come in order: what was recorded before it is not expected any more.
    pub(crate) fn knows(&mut self, entry: &Entry) -> bool {
        let same = |kind: &EventKind| match (kind, entry) {
            (EventKind::Message { speaker: Speaker::User, text, transform, .. }, Entry::User(said)) => {
                text == said || transform.as_ref().is_some_and(|t| t.sent == *said) || said.contains(text.as_str())
            }
            (EventKind::Message { speaker: Speaker::Agent, text, .. }, Entry::Agent(said)) => text == said,
            (EventKind::Notice { text, .. }, Entry::User(said)) => text == said,
            (EventKind::Tool { tool, target, .. }, Entry::Tool { tool: t, target: on }) => tool == t && target == on,
            _ => false,
        };
        let Some(at) = self.recorded.iter().position(same) else { return false };
        self.recorded.drain(..=at);
        true
    }
}

impl Engine {
    /// From now on the terminals started here are held by `holder`.
    #[cfg(unix)]
    pub fn set_holder(&mut self, holder: Holder) {
        self.holder = Some(holder);
    }

    /// Terminals started now go on when Duolo quits.
    pub fn keeps_agents(&self) -> bool {
        #[cfg(unix)]
        return self.holder.as_ref().is_some_and(|holder| !holder.is_gone());
        #[cfg(not(unix))]
        false
    }

    /// Runs an agent's program in a terminal: the holder's, or without one this process's.
    pub(crate) fn start_session(&self, key: AgentKey, spec: SessionSpec) -> Result<Session> {
        #[cfg(unix)]
        if let Some(holder) = self.holder.as_ref().filter(|holder| !holder.is_gone()) {
            let account = self.accounts.used.get(&key).map(|account| account.id());
            let label = Label { task: key.task, agent: key.agent, account, env: spec.env.clone() };
            match Session::spawn_held(spec.clone(), holder, serde_json::to_value(label)?) {
                Err(err) if !matches!(err.downcast_ref(), Some(UserError::CommandNotFound { .. })) => {
                    eprintln!("task {} agent {}: not held: {err:#}", key.task, key.agent);
                }
                result => return result,
            }
        }
        #[cfg(not(unix))]
        let _ = key;
        Session::spawn(spec)
    }

    /// Whether the agent goes on when Duolo quits.
    pub(crate) fn is_kept(&self, key: AgentKey) -> bool {
        self.sessions.get(&key).is_some_and(Session::is_held)
    }

    /// How many of [`Engine::live_agent_count`] go on when Duolo quits ([`Engine::take_leave`]).
    pub fn kept_agent_count(&mut self) -> usize {
        self.sessions.values_mut().filter_map(|s| (s.is_held() && s.poll_exit().is_none()).then_some(())).count()
    }

    /// Like [`Engine::take_shutdown`], but agents a holder keeps go on. The others end;
    /// [`Engine::prepare_restart`] before this has them resume at the next start.
    pub fn take_leave(&mut self) -> impl FnOnce() + Send + 'static + use<> {
        // First: messages waiting for them are kept while they are known to be there.
        self.save_waiting_messages();
        let kept: Vec<Session> = self.sessions.extract_if(|_, session| session.is_held()).map(|(_, s)| s).collect();
        let stop = self.take_shutdown_keeping_messages();
        move || {
            std::thread::scope(|scope| {
                for session in kept {
                    scope.spawn(move || session.leave());
                }
                scope.spawn(stop);
            });
        }
    }

    /// The tools' port the kept agents were told: their next Duolo listens there again.
    pub fn kept_tools_port(&self) -> Option<u16> {
        self.tools.kept_port
    }

    fn knows(&self, key: AgentKey) -> bool {
        !self.is_closing(key.task) && self.state.task(key.task).is_some_and(|t| t.agent(key.agent).is_some())
    }

    fn screen_rules(&self, key: AgentKey) -> Result<Rules> {
        let screen = self.plugin_of(key)?.screen();
        Ok(Rules { approval: screen.approval.clone(), busy: screen.busy.clone() })
    }

    /// The agent goes on here as if this process had started it.
    fn take_over(&mut self, label: Label, session: Session, since: SystemTime, catch_up: CatchUp) {
        let key = label.key();
        if self.check_staying().is_err() {
            return session.leave();
        }
        // Dropped, a session ends its program: never two agents at one task's work.
        if !self.knows(key) || self.sessions.contains_key(&key) || self.chats.contains_key(&key) {
            return drop(session);
        }
        if let Some(token) = label.var(SESSION_ENV) {
            self.tools.restore(key, token, label.var(PORT_ENV).and_then(|port| port.parse().ok()));
        }
        let kind = self.plugin_of(key).map(|plugin| plugin.kind()).ok();
        let accounts = kind.and_then(|kind| self.accounts_of(&kind).ok()).unwrap_or_default();
        if let Some(account) = accounts.into_iter().find(|a| Some(a.id()) == label.account) {
            self.accounts.used.insert(key, account);
        }
        self.sizes.insert(key, session.size());
        self.launch_env.insert(key, label.env);
        self.sessions.insert(key, session);
        self.new_session_id(key);
        self.start_prompt_goes(key, StartPrompt::None);
        // It isn't started again.
        let marked = self.state.task(key.task).and_then(|t| t.agent(key.agent)).is_some_and(|a| a.resume_on_start);
        if marked {
            let cleared = self.update(|state| {
                if let Some(agent) = state.task_mut(key.task).and_then(|t| t.agent_mut(key.agent)) {
                    agent.resume_on_start = false;
                }
                Ok(())
            });
            if let Err(err) = cleared {
                eprintln!("task {} agent {}: {err:#}", key.task, key.agent);
            }
        }
        self.live.catch_up.insert(key, catch_up);
        self.watch_transcript_since(key, true, Some(since));
        self.changes.raise();
    }
}

/// Has terminals started from now on held by a process that outlives this one: `program` is Duolo's own, `build` its
/// version. Takes a moment, once at startup.
pub fn open_holder(engine: &Mutex<Engine>, program: &Path, build: &str) {
    #[cfg(unix)]
    {
        let (root, log) = {
            let engine = lock(engine);
            (engine.paths().root().to_path_buf(), engine.paths().logs().join("hold.log"))
        };
        match Holder::open(&root, program, build, &log) {
            Ok(holder) => lock(engine).set_holder(holder),
            Err(err) => eprintln!("agents end with Duolo: {err:#}"),
        }
    }
    #[cfg(not(unix))]
    let _ = (engine, program, build);
}

/// Picks up the agents an earlier Duolo left running; how many. Those another one is connected to only when it is
/// being replaced by this one (`take`). Before anything starts an agent.
#[cfg(unix)]
pub fn pick_up(engine: &Mutex<Engine>, take: bool) -> usize {
    let (root, events) = {
        let engine = lock(engine);
        (engine.paths().root().to_path_buf(), engine.paths().events())
    };
    let mut picked_up = 0;
    let mut gone = Vec::new();
    for kept in Kept::all(&root) {
        // From a version that says it another way: not touched.
        let Ok(label) = serde_json::from_value::<Label>(kept.label().clone()) else { continue };
        if kept.is_attached() && !take {
            continue;
        }
        let key = label.key();
        let (known, rules, hook) = {
            let engine = lock(engine);
            (engine.knows(key), engine.screen_rules(key).unwrap_or_default(), engine.output_hook())
        };
        if !known {
            gone.push(kept);
            continue;
        }
        let left = kept.away_since().map_or_else(SystemTime::now, |at| UNIX_EPOCH + Duration::from_millis(at));
        let since = left.checked_sub(TRAILS).unwrap_or(left);
        let recorded = crate::events::read_since(&events, key.task, 0).unwrap_or_default();
        let catch_up = CatchUp::new(recorded, key.agent, since.checked_sub(TRAILS).unwrap_or(since));
        match Session::attach_held(&kept, rules, Some(hook)) {
            Ok(session) => {
                lock(engine).take_over(label, session, since, catch_up);
                picked_up += 1;
            }
            Err(err) => eprintln!("task {} agent {}: cannot pick it up: {err:#}", key.task, key.agent),
        }
    }
    // Their tasks were closed or changed agents while Duolo was away.
    if !gone.is_empty() {
        std::thread::spawn(move || Kept::end(&gone));
    }
    picked_up
}

#[cfg(not(unix))]
pub fn pick_up(_: &Mutex<Engine>, _take: bool) -> usize {
    0
}

/// Ends the agents of `task` a holder has, whichever Duolo started them, and waits until they are gone.
pub(crate) fn end_task(root: &Path, task: TaskId) {
    end_where(root, |label| label.task == task);
}

/// Ends every agent a holder has, without the engine: for when that doesn't answer.
pub fn end_all(root: &Path) {
    end_where(root, |_| true);
}

/// Ends the agents a holder has whose task was closed or handed to another agent, for a process that changed that
/// while no Duolo is there to do it.
pub fn end_replaced(engine: &Mutex<Engine>) {
    let engine = lock(engine);
    let (root, state) = (engine.paths().root().to_path_buf(), engine.state().clone());
    drop(engine);
    end_where(&root, |label| state.task(label.task).is_none_or(|t| t.agent(label.agent).is_none()));
}

fn end_where(root: &Path, matches: impl Fn(&Label) -> bool) {
    #[cfg(unix)]
    {
        let wanted = |kept: &Kept| serde_json::from_value(kept.label().clone()).is_ok_and(|label| matches(&label));
        let ending: Vec<Kept> = Kept::all(root).into_iter().filter(wanted).collect();
        Kept::end(&ending);
    }
    #[cfg(not(unix))]
    let _ = (root, matches);
}

#[cfg(all(test, unix))]
mod tests {
    use duolo_core::Paths;

    use super::*;
    use crate::live::tests::engine;

    /// A holder in this process, for data folder `root`: it is there before the engine asks for one.
    fn run_holder(root: &Path) {
        let run = root.join("run");
        std::fs::create_dir_all(&run).unwrap();
        let socket = run.join("hold-test.sock");
        let bound = socket.clone();
        std::thread::spawn(move || duolo_pty::holder::run(&bound, "test"));
        wait_until("the holder", || std::os::unix::net::UnixStream::connect(&socket).is_ok());
    }

    #[track_caller]
    fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !done() {
            assert!(Instant::now() < deadline, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn alive(pid: u32) -> bool {
        let table = std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().unwrap();
        let state = String::from_utf8_lossy(&table.stdout).trim().to_string();
        !state.is_empty() && !state.starts_with('Z')
    }

    fn said(engine: &Mutex<Engine>, task: TaskId) -> Vec<String> {
        let mut engine = lock(engine);
        engine.poll_events();
        let events = engine.events_since(task, 0).unwrap();
        let text = |e: TaskEvent| match e.kind {
            EventKind::Message { text, .. } => Some(text),
            _ => None,
        };
        events.into_iter().filter_map(text).collect()
    }

    fn open(engine: Engine) -> Mutex<Engine> {
        let engine = Mutex::new(engine);
        open_holder(&engine, Path::new("/nonexistent"), "test");
        assert!(lock(&engine).keeps_agents());
        engine
    }

    fn pid(engine: &Mutex<Engine>, key: AgentKey) -> u32 {
        lock(engine).sessions[&key].pid().unwrap()
    }

    #[test]
    fn an_agent_goes_on_without_duolo_and_the_next_one_knows_what_it_said() {
        // Records its session as Claude Code does: one line at once, one when `go` is there.
        let script = r#"while [ $# -gt 0 ] && [ "$1" != --session-id ]; do shift; done
            for up in .. ../.. ../../.. ../../../..; do
                [ -d "$up/user-home" ] && SESSIONS="$up/user-home/.claude/projects/$(pwd -P | sed 's/[^A-Za-z0-9]/-/g')"
            done
            file="$SESSIONS/$2.jsonl"
            say() { printf '{"type":"assistant","timestamp":"%s","message":{"content":[{"type":"text","text":"%s"}]}}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$file"; }
            say before; while [ ! -e "$SESSIONS/go" ]; do sleep 0.05; done; say meanwhile; exec sleep 300"#;
        let (dir, mut engine, project) = engine(script);
        let task = engine.create_task(&project, "Export orders").unwrap();
        let key = engine.writer_key(task).unwrap();
        let folder = engine.state.task(task).unwrap().folder().canonicalize().unwrap();
        let folder: String =
            folder.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
        let user_home = dir.path().join("user-home");
        let sessions = user_home.join(".claude/projects").join(folder);
        std::fs::create_dir_all(&sessions).unwrap();
        engine.enable_agent_tools(4567);
        let paths: Paths = engine.paths().clone();
        run_holder(paths.root());

        let first = open(engine);
        lock(&first).start_agent(key).unwrap();
        wait_until("what it said", || said(&first, task) == ["before"]);
        let before = pid(&first, key);
        let token = lock(&first).launch_env[&key].iter().find(|(n, _)| n == SESSION_ENV).unwrap().1.clone();
        assert_eq!(lock(&first).kept_agent_count(), 1);
        assert_eq!(lock(&first).working_count(), 0);
        assert_eq!(lock(&first).prepare_restart().unwrap(), 0, "nothing to resume: it goes on");
        let leave = lock(&first).take_leave();
        leave();
        drop(first);
        assert!(alive(before));
        std::fs::write(sessions.join("go"), "").unwrap();
        std::thread::sleep(Duration::from_millis(300));

        let mut engine = Engine::open(paths).unwrap();
        engine.set_agent_home(user_home);
        let second = open(engine);
        let slow = crate::held::slow_calls();
        assert_eq!(pick_up(&second, true), 1);
        assert_eq!(crate::held::slow_calls(), slow);
        assert_eq!(pid(&second, key), before);
        assert_eq!(lock(&second).kept_tools_port(), Some(4567));
        assert_eq!(lock(&second).tool_task(&token).unwrap(), task);
        wait_until("what it said meanwhile", || said(&second, task).len() > 1);
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(said(&second, task), ["before", "meanwhile"], "each once");

        let stop = lock(&second).take_shutdown();
        stop();
        assert!(!alive(before), "stopping everything ends it");
    }

    #[test]
    fn a_task_closed_or_handed_over_meanwhile_ends_its_agent() {
        let (_dir, mut engine, project) = engine("exec sleep 300");
        let paths = engine.paths().clone();
        run_holder(paths.root());
        let tasks = [(); 3].map(|()| engine.create_task(&project, "Export orders").unwrap());
        let keys = tasks.map(|task| engine.writer_key(task).unwrap());
        let first = open(engine);
        let pids = keys.map(|key| {
            lock(&first).start_agent(key).unwrap();
            pid(&first, key)
        });
        let leave = lock(&first).take_leave();
        leave();
        drop(first);

        // The command line, with no Duolo open.
        let cli = Mutex::new(Engine::open(paths.clone()).unwrap());
        crate::ops::close_task(&cli, tasks[0]).unwrap();
        assert!(!alive(pids[0]), "before its folder is saved and deleted");
        let other = {
            let cli = lock(&cli);
            let current = cli.plugin_of(keys[1]).unwrap().kind();
            let other =
                cli.agents().iter().map(|plugin| plugin.kind()).find(|kind| *kind != current && !kind.is_shell());
            other.unwrap()
        };
        lock(&cli).switch_writer(tasks[1], other).unwrap();
        assert!(alive(pids[1]));
        end_replaced(&cli);
        assert!(!alive(pids[1]) && alive(pids[2]));

        // Gone from the list by the time Duolo opens again.
        lock(&cli)
            .update(|state| {
                state.tasks.retain(|t| t.id != tasks[2]);
                Ok(())
            })
            .unwrap();
        let next = open(Engine::open(paths).unwrap());
        assert_eq!(pick_up(&next, true), 0);
        wait_until("the last one ends", || !alive(pids[2]));
    }
}
