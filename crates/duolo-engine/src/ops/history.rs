//! Resume an existing conversation in its own folder. No checkout, setup shell or new-task prompt hooks.
//!
//! Like Orca's Agent Session History: every agent's sessions in every folder, newest first. One in a project is
//! resumed in place in its folder; one elsewhere adds its folder (its repository) as a project first.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{ensure, Result};
use duolo_agent::{Entry, HistoricalSession, Home, Plugin};
use duolo_core::{
    paths::{is_within, same_folder},
    AgentKind, EventKind, ProjectId, Speaker, State, Surface, Task, TaskId, UserError,
};

use super::{lock, Engine, TaskOptions};

/// How many of an agent's newest sessions a listing reads unless all are asked for (Orca's default depth).
pub const HISTORY_LIMIT: usize = 1000;

fn folder_tasks<'a>(state: &'a State, folder: &'a Path) -> impl Iterator<Item = &'a Task> {
    state.tasks.iter().filter(move |t| same_folder(t.folder(), folder))
}

fn owner(state: &State, folder: &Path, kind: &AgentKind, id: &str) -> Option<TaskId> {
    folder_tasks(state, folder)
        .find(|t| t.agents.iter().chain(&t.retired).any(|a| &a.kind == kind && a.session.as_deref() == Some(id)))
        .map(|t| t.id)
}

/// The account, its history folder and the command that will resume it must all come from the same choice.
struct Reader {
    plugin: Plugin,
    account: duolo_agent::Account,
    /// The variables the user gave the agent in Settings.
    set: duolo_core::UserEnv,
    home: Home,
    remove: Vec<String>,
}

fn reader(engine: &Mutex<Engine>, kind: &AgentKind) -> Result<Reader> {
    let (plugin, accounts, chosen, home, remove) = {
        let engine = lock(engine);
        let plugin = engine.available_agent(kind)?;
        ensure!(plugin.supports_history(), UserError::SessionUnavailable);
        (
            plugin.clone(),
            engine.account_reader(kind)?,
            engine.chosen_account_id(kind),
            engine.live.home.clone(),
            engine.agents().env_remove(),
        )
    };
    // Which conversations the account can open depends on its version.
    plugin.probe_account_version();
    let (account, set) = accounts.selected(chosen);
    let home = plugin.home_for(&home, &account, &set);
    Ok(Reader { plugin, account, set, home, remove })
}

/// Check the folder and version without holding the engine: it may run the agent for its version.
fn usable_reader(engine: &Mutex<Engine>, folder: &Path, kind: &AgentKind) -> Result<Reader> {
    let found = reader(engine, kind)?;
    ensure!(folder.is_dir() && crate::env::agent_usable(&found.plugin), UserError::SessionUnavailable);
    Ok(found)
}

/// A folder and the same folder with links followed, for telling whether a session's folder is inside it without
/// resolving each session's folder (that can ask for access to protected folders or hang on a network drive).
fn both(folder: &Path) -> Vec<PathBuf> {
    let real = folder.canonicalize().ok().filter(|real| real != folder);
    std::iter::once(folder.to_path_buf()).chain(real).collect()
}

/// Installed agents that can list and resume their sessions: id and name.
pub fn history_agents(engine: &Mutex<Engine>) -> Vec<(String, String)> {
    let agents = lock(engine).available_agents();
    let candidates: Vec<_> = agents.iter().filter(|p| p.supports_history() && p.is_installed()).collect();
    std::thread::scope(|scope| {
        let checks: Vec<_> = candidates
            .into_iter()
            .map(|plugin| {
                scope
                    .spawn(move || crate::env::agent_usable(plugin).then(|| (plugin.id().into(), plugin.name().into())))
            })
            .collect();
        checks.into_iter().filter_map(|handle| handle.join().ok().flatten()).collect()
    })
}

/// A session [`session_history`] found.
#[derive(Debug)]
pub struct HistoryRow {
    pub session: HistoricalSession,
    pub kind: AgentKind,
    /// The folder it works in.
    pub folder: PathBuf,
    /// The project that folder is in; None: none is, resuming adds one.
    pub project: Option<ProjectId>,
    /// The folder inside that project's root; empty at the root or in no project.
    pub inside: PathBuf,
    /// The nested repository it works in.
    pub repo: Option<PathBuf>,
    /// The task already resuming it: opening that one is all resuming does.
    pub task: Option<TaskId>,
}

#[derive(Debug, Default)]
pub struct History {
    /// Newest first.
    pub rows: Vec<HistoryRow>,
    /// Only the newest [`HISTORY_LIMIT`] were read: there are more.
    pub more: bool,
}

/// The agent `kind`'s sessions in a project (`Some`, in any folder inside it), or in every folder (`None`),
/// newest first; the newest [`HISTORY_LIMIT`] unless `all`. Duolo's own folders (task worktrees, review copies, its
/// scratch folders, the bot's project) are left out.
pub fn session_history(
    engine: &Mutex<Engine>,
    project: Option<&ProjectId>,
    kind: &AgentKind,
    all: bool,
) -> Result<History> {
    let Reader { plugin, home, remove, .. } = reader(engine, kind)?;
    let (projects, scope, own, taken) = {
        let engine = lock(engine);
        let state = engine.state();
        let projects: Vec<(ProjectId, PathBuf)> = state
            .projects
            .iter()
            .filter(|p| state.bot_project.as_ref() != Some(&p.id))
            .map(|p| (p.id.clone(), p.root.clone()))
            .collect();
        let scope = match project {
            Some(id) => Some(state.project(id).ok_or(UserError::ProjectNotFound)?.root.clone()),
            None => None,
        };
        let mut own = vec![engine.paths().worktrees(), engine.paths().reviews()];
        own.extend(engine.paths().moved_worktrees());
        own.extend(state.bot_project.as_ref().and_then(|id| state.project(id)).map(|p| p.root.clone()));
        // The sessions tasks already have: id -> the tasks' folders.
        let mut taken: HashMap<String, Vec<(PathBuf, TaskId)>> = HashMap::new();
        for task in &state.tasks {
            for agent in task.agents.iter().chain(&task.retired).filter(|a| &a.kind == kind) {
                if let Some(id) = &agent.session {
                    taken.entry(id.clone()).or_default().push((task.folder().to_path_buf(), task.id));
                }
            }
        }
        (projects, scope, own, taken)
    };
    ensure!(crate::env::agent_usable(&plugin), UserError::SessionUnavailable);

    // Folders are told apart by their text, each project folder resolved once (see `both`).
    let roots: Vec<(ProjectId, PathBuf, Vec<PathBuf>)> =
        projects.iter().map(|(id, root)| (id.clone(), root.clone(), both(root))).collect();
    let scope = scope.map(|root| both(&root));
    let own: Vec<PathBuf> = own.iter().flat_map(|dir| both(dir)).collect();
    let temp = both(&std::env::temp_dir());
    let keep = |dir: &Path| {
        let duolo_scratch = temp.iter().any(|t| {
            dir.strip_prefix(t)
                .ok()
                .and_then(|rest| rest.components().next())
                .is_some_and(|first| first.as_os_str().to_string_lossy().starts_with("duolo"))
        });
        match &scope {
            Some(scope) => scope.iter().any(|root| is_within(dir, root)),
            None => !duolo_scratch && !own.iter().any(|o| is_within(dir, o)),
        }
    };
    // Where agents that don't record the folder are looked for: the projects and their repositories. Walked only
    // for those agents: it can ask for access to protected folders or wait on a network drive.
    let looked: Vec<&(ProjectId, PathBuf, Vec<PathBuf>)> = match &scope {
        Some(scope) => roots.iter().filter(|(_, root, _)| scope.iter().any(|s| same_folder(s, root))).collect(),
        None => roots.iter().collect(),
    };
    let folders = || {
        let mut folders = Vec::new();
        for (_, root, _) in &looked {
            if std::fs::read_dir(root).is_err() {
                continue;
            }
            folders.push(root.clone());
            folders.extend(crate::repos_in(root).into_iter().filter(|repo| !same_folder(repo, root)));
        }
        folders
    };
    let limit = if all { usize::MAX } else { HISTORY_LIMIT };
    let (found, more) = plugin.history_everywhere(&folders, &keep, limit, &home, remove)?;

    let mut deepest: Vec<&(ProjectId, PathBuf, Vec<PathBuf>)> = roots.iter().collect();
    deepest.sort_by_key(|(_, root, _)| std::cmp::Reverse(root.components().count()));
    let mut repo_of: HashMap<PathBuf, bool> = HashMap::new();
    let rows = found
        .into_iter()
        .map(|(folder, session)| {
            let home_project =
                deepest.iter().find_map(|(id, _, paths)| paths.iter().find(|p| is_within(&folder, p)).map(|p| (id, p)));
            let project = home_project.map(|(id, _)| id.clone());
            // Counted from the path it matched by: the session may name the real one of a linked project folder.
            let inside: PathBuf = home_project
                .map(|(_, matched)| folder.components().skip(matched.components().count()).collect())
                .unwrap_or_default();
            // Only folders in a project are looked at on disk: they are the user's own and reachable.
            let repo = (!inside.as_os_str().is_empty()
                && *repo_of.entry(folder.clone()).or_insert_with(|| duolo_git::is_repo_root(&folder)))
            .then(|| folder.clone());
            let tasks = taken.get(&session.id).into_iter().flatten();
            let task = tasks.into_iter().find(|(dir, _)| same_folder(dir, &folder)).map(|(_, task)| *task);
            HistoryRow { session, kind: kind.clone(), folder, project, inside, repo, task }
        })
        .collect();
    Ok(History { rows, more })
}

/// Resumes session `id` of agent `kind` in place in `folder`, in a new task of its project (`project`, or the one
/// the folder is in). A folder in no project adds its repository (or the folder) as one first, unless that is the
/// home folder or a drive's top. A session a task already resumes returns that task.
pub fn import_session(
    engine: &Mutex<Engine>,
    project: Option<&ProjectId>,
    folder: &Path,
    kind: &AgentKind,
    id: &str,
) -> Result<TaskId> {
    let Reader { plugin, home, remove, account, .. } = usable_reader(engine, folder, kind)?;
    // Folders are resolved and git asked before taking the engine: either can take a while.
    let projects: Vec<(ProjectId, PathBuf)> = {
        let engine = lock(engine);
        let state = engine.state();
        let user = state.projects.iter().filter(|p| state.bot_project.as_ref() != Some(&p.id));
        user.map(|p| (p.id.clone(), p.root.clone())).collect()
    };
    let here = both(folder);
    let holds = |root: &Path| both(root).iter().any(|r| here.iter().any(|f| is_within(f, r)));
    let chosen = match project {
        Some(id) => {
            let (_, root) = projects.iter().find(|(p, _)| p == id).ok_or(UserError::ProjectNotFound)?;
            ensure!(holds(root), UserError::SessionUnavailable);
            Some(id.clone())
        }
        // The deepest project the folder is in.
        None => {
            let mut holding: Vec<_> = projects.iter().filter(|(_, root)| holds(root)).collect();
            holding.sort_by_key(|(_, root)| std::cmp::Reverse(root.components().count()));
            holding.first().map(|(id, _)| id.clone())
        }
    };
    let row = plugin.history(folder, &home, remove, Some(id))?.pop().ok_or(UserError::SessionUnavailable)?;
    let new_root = duolo_git::repo_root(folder).unwrap_or_else(|_| folder.to_path_buf());
    let is_repo = duolo_git::is_repo_root(folder);

    let mut engine = lock(engine);
    if let Some(task) = owner(engine.state(), folder, kind, id) {
        return Ok(task);
    }
    let project = match chosen {
        Some(project) => project,
        None => {
            let home_dir = duolo_core::process::home_dir();
            let broad = new_root.parent().is_none() || same_folder(&home_dir, &new_root);
            ensure!(!broad, UserError::ProjectTooBroad { path: new_root.display().to_string() });
            engine.add_project(&new_root)?
        }
    };
    let project = engine.state().project(&project).ok_or(UserError::ProjectNotFound)?.clone();
    let opts = TaskOptions { title: Some(duolo_core::text::derive_title(&row.title)), ..Default::default() };
    let mut task = engine.prepare_in_place(folder.to_path_buf(), &project, "", kind.clone(), None, &opts)?.task;
    if is_repo && !same_folder(folder, &project.root) {
        task.repo = Some(folder.to_path_buf());
    }
    let writer = &mut task.agents[0];
    writer.launched = true;
    writer.imported = true;
    writer.session = Some(row.id);
    writer.session_account = plugin.sessions_apart().then(|| account.id());
    writer.surface = Surface::Terminal;
    let task_id = task.id;
    let added = engine.update(|state| {
        ensure!(state.project(&project.id).is_some_and(|p| p.root == project.root), UserError::ProjectNotFound);
        if let Some(existing) = owner(state, folder, kind, id) {
            return Ok(existing);
        }
        state.tasks.push(task);
        Ok(task_id)
    })?;
    if added == task_id {
        engine.share_sessions(task_id);
        engine.record_renamed(task_id, true);
        for entry in row.messages {
            let (speaker, text) = match entry {
                Entry::User(text) => (Speaker::User, text),
                Entry::Agent(text) => (Speaker::Agent, text),
                Entry::Tool { .. } => continue,
            };
            engine.record(task_id, EventKind::Message { agent: 0, speaker, text, transform: None, images: Vec::new() });
        }
    }
    Ok(added)
}

/// The latest turns of session `id` (at most 20) as (said by the user, text), for a look before resuming it. Empty
/// when the agent's records can't be read.
pub fn session_preview(
    engine: &Mutex<Engine>,
    folder: &Path,
    kind: &AgentKind,
    id: &str,
) -> Result<Vec<(bool, String)>> {
    let Reader { plugin, home, remove, .. } = usable_reader(engine, folder, kind)?;
    let row = plugin.history(folder, &home, remove, Some(id))?.pop().ok_or(UserError::SessionUnavailable)?;
    Ok(row
        .messages
        .into_iter()
        .filter_map(|entry| match entry {
            Entry::User(text) => Some((true, text)),
            Entry::Agent(text) => Some((false, text)),
            Entry::Tool { .. } => None,
        })
        .collect())
}

/// A command line that resumes session `id` in `folder`, for the user's own terminal.
pub fn resume_command(engine: &Mutex<Engine>, folder: &Path, kind: &AgentKind, id: &str) -> Result<String> {
    let Reader { plugin, account, set, .. } = usable_reader(engine, folder, kind)?;
    let argv = plugin.resume_command(id).ok_or(UserError::SessionUnavailable)?;
    // The account and the place it was found in: another may not have it.
    let command = plugin.run_as(&account, &plugin.data_vars(&set)).command(argv.into());
    Ok(command_line(&folder.display().to_string(), &command.env, &command.argv, cfg!(windows)))
}

/// `argv` run in `folder` with the variables `env`, as a line to paste into a terminal: PowerShell's on Windows (the shell its terminals
/// open by default; Windows PowerShell 5.1 has no `&&`), a POSIX shell's elsewhere. The agent is not started when
/// the folder can't be entered.
fn command_line(folder: &str, env: &[(String, String)], argv: &[String], powershell: bool) -> String {
    let quote = |arg: &str| {
        let plain = if powershell { "-_./=:\\" } else { "-_./=:@%+," };
        if !arg.is_empty() && arg.chars().all(|c| c.is_ascii_alphanumeric() || plain.contains(c)) {
            arg.to_string()
        } else if powershell {
            format!("'{}'", arg.replace('\'', "''"))
        } else {
            format!("'{}'", arg.replace('\'', r"'\''"))
        }
    };
    let command: Vec<String> = argv.iter().map(|a| quote(a)).collect();
    if powershell {
        // A failing `cd` with `Stop` ends the whole pasted line; `&` runs a command whose name may be quoted.
        let cd = format!("cd -LiteralPath {} -ErrorAction Stop", quote(folder));
        let run = format!("& {}", command.join(" "));
        if env.is_empty() {
            return format!("{cd}; {run}");
        }
        // A script block scopes the saved values, but environment variables are process-wide. Restore absent
        // variables as well, including after a failing command or Ctrl+C.
        let mut save = String::new();
        let mut set = String::new();
        let mut restore = String::new();
        for (i, (k, v)) in env.iter().enumerate() {
            save.push_str(&format!("$old{i}=$env:{k}; "));
            set.push_str(&format!("$env:{k}='{}'; ", v.replace('\'', "''")));
            restore.push_str(&format!("$env:{k}=$old{i}; "));
        }
        format!("{cd}; & {{ {save}try {{ {set}{run} }} finally {{ {restore}}} }}")
    } else {
        // `env` works the same in bash, zsh and fish.
        let sets: String = env.iter().map(|(k, v)| format!("{k}={} ", quote(v))).collect();
        let sets = if env.is_empty() { sets } else { format!("env {sets}") };
        format!("cd {} && {sets}{}", quote(folder), command.join(" "))
    }
}

#[cfg(test)]
mod command_line_tests {
    use super::command_line;

    fn argv(args: &[&str]) -> Vec<String> {
        args.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn a_posix_shell_line_enters_the_folder_first() {
        let line = command_line("/work/it's here", &[], &argv(&["claude", "--resume", "s-1"]), false);
        assert_eq!(line, r"cd '/work/it'\''s here' && claude --resume s-1");
    }

    #[test]
    fn the_account_a_session_is_in_goes_with_the_line() {
        let env = [("X_HOME".to_string(), "/my accounts/2".to_string())];
        let args = argv(&["x", "--resume", "s-1"]);
        assert_eq!(command_line("/w", &env, &args, false), "cd /w && env X_HOME='/my accounts/2' x --resume s-1");
        assert_eq!(
            command_line("/w", &env, &args, true),
            "cd -LiteralPath /w -ErrorAction Stop; & { $old0=$env:X_HOME; try { $env:X_HOME='/my accounts/2'; & x --resume s-1 } finally { $env:X_HOME=$old0; } }"
        );
    }

    #[cfg(windows)]
    #[test]
    fn powershell_restores_both_set_and_unset_variables_after_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let env = [("XDG_DATA_HOME".into(), "other's data".into()), ("OPENCODE_DB".into(), "other.db".into())];
        let line = command_line(&dir.path().display().to_string(), &env, &argv(&["Test-Account"]), true);
        let script = format!(
            r#"
            function Test-Account {{
                if ($env:XDG_DATA_HOME -ne "other's data" -or $env:OPENCODE_DB -ne 'other.db') {{ exit 1 }}
                throw 'interrupted'
            }}
            try {{ {line} }} catch {{ if ($_.Exception.Message -ne 'interrupted') {{ exit 2 }} }}
            if ($env:XDG_DATA_HOME -ne 'original' -or (Test-Path Env:OPENCODE_DB)) {{ exit 3 }}
            exit 0
        "#
        );
        let status = duolo_core::process::command("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .env("XDG_DATA_HOME", "original")
            .env_remove("OPENCODE_DB")
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn a_powershell_line_works_without_and_and() {
        let line =
            command_line(r"C:\Users\o'neil\shop", &[], &argv(&[r"C:\bin\goose.exe", "session", "--resume"]), true);
        assert_eq!(
            line,
            r"cd -LiteralPath 'C:\Users\o''neil\shop' -ErrorAction Stop; & C:\bin\goose.exe session --resume"
        );
        let spaced = command_line(r"D:\my work", &[], &argv(&["codex", "-c", "a b"]), true);
        assert_eq!(spaced, r"cd -LiteralPath 'D:\my work' -ErrorAction Stop; & codex -c 'a b'");
    }
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use std::{
        fs,
        time::{Duration, Instant},
    };

    use super::*;
    use crate::engine::tests::engine_with_repo;

    /// The `kind` sessions listed for `project` (all projects when None): id and the task resuming it.
    fn listed(engine: &Mutex<Engine>, project: Option<&ProjectId>, kind: &str) -> Vec<(String, Option<TaskId>)> {
        let history = session_history(engine, project, &AgentKind(kind.into()), false).unwrap();
        history.rows.into_iter().map(|row| (row.session.id, row.task)).collect()
    }

    #[test]
    fn review_imported_pi() {
        let (dir, engine, project) = engine_with_repo();
        let root = engine.state().project(&project).unwrap().root.clone();
        let paths = engine.paths().clone();
        drop(engine);
        fs::write(
            paths.root().join("config.toml"),
            "[agents.pi]\ncommand = \"sh\"\nargs = [\"-c\", \"cat\", \"agent\"]\n",
        )
        .unwrap();
        let other = paths.root().join("accounts/pi/2");
        let folder = root.display().to_string();
        let name = format!("--{}--", folder.trim_start_matches(['/', '\\']).replace(['/', '\\', ':'], "-"));
        let records = other.join("sessions").join(name);
        fs::create_dir_all(&records).unwrap();
        let head = serde_json::json!({"type":"session","id":"billing","cwd":root});
        let msg = serde_json::json!({"type":"message","message":{"role":"user","content":"Billing"}});
        fs::write(records.join("1700_billing.jsonl"), format!("{head}\n{msg}\n")).unwrap();
        let open = || {
            let mut engine = Engine::open(paths.clone()).unwrap();
            engine.live.home = Home::With(vec![("PI_CODING_AGENT_DIR".into(), dir.path().join("empty").into())]);
            engine
        };
        let pi = AgentKind("pi".into());
        let mut engine = open();
        engine.choose_account(&pi, &other.display().to_string()).unwrap();
        let id = import_session(&Mutex::new(engine), Some(&project), &root, &pi, "billing").unwrap();
        let mut engine = open();
        let key = engine.writer_key(id).unwrap();
        engine.start_agent(key).unwrap();
        assert_eq!(engine.started_account(key), Some(other.display().to_string()));
        engine.stop_agent(key);
    }

    #[test]
    fn upgrade_v1_v2() {
        // Every way of starting the agent, the command line's too, which has the engine to itself.
        for shared_engine in [true, false] {
            upgrade_with_legacy_session(false, shared_engine);
            upgrade_with_legacy_session(true, shared_engine);
        }
    }

    /// A session from before accounts were noted is in the default one: resumed there, left behind in another.
    fn upgrade_with_legacy_session(another_account: bool, shared_engine: bool) {
        use std::os::unix::fs::PermissionsExt;
        let (dir, engine, project) = engine_with_repo();
        let paths = engine.paths().clone();
        drop(engine);
        let program = dir.path().join("opencode");
        fs::write(&program, "#!/bin/sh\necho \"$*\" > args; cat\n").unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        let command = program.display().to_string();
        fs::write(paths.root().join("config.toml"), format!("[agents.opencode]\ncommand = {command:?}\n")).unwrap();
        let kind = AgentKind("opencode".into());
        let other = paths.root().join("accounts/opencode/2");
        fs::create_dir_all(&other).unwrap();
        let open = |version: &str| {
            duolo_core::process::remember(&command, &["--version".into()], version);
            let mut engine = Engine::open(paths.clone()).unwrap();
            engine.live.home = Home::With(vec![("HOME".into(), dir.path().join("user-home").into())]);
            engine
        };
        let mut engine = open("1.19.6");
        let opts = TaskOptions { writer: Some(kind.clone()), ..Default::default() };
        let task = engine.create_task_with(&project, "Export orders", &opts).unwrap();
        let key = engine.writer_key(task).unwrap();
        engine.start_agent(key).unwrap();
        engine.set_session(key, "ses_old".into());
        engine.stop_agent(key);
        assert!(engine.state().task(task).unwrap().agents[0].session_account.is_none());
        drop(engine);
        let mut engine = open("2.0.0");
        if another_account {
            engine.choose_account(&kind, &other.display().to_string()).unwrap();
        }
        if shared_engine {
            let shared = Mutex::new(engine);
            let before = crate::held::slow_calls();
            super::super::start_agent(&shared, key).unwrap();
            assert_eq!(crate::held::slow_calls(), before);
            engine = shared.into_inner().unwrap();
        } else {
            engine.start_agent(key).unwrap();
        }
        let agent = &engine.state().task(task).unwrap().agents[0];
        if another_account {
            assert_ne!(agent.session.as_deref(), Some("ses_old"));
            assert!(agent.prompt.as_deref().unwrap().contains("new session"));
        } else {
            assert_eq!(agent.session.as_deref(), Some("ses_old"));
            assert_eq!(agent.session_account.as_deref(), Some(""));
        }
        engine.stop_agent(key);
    }

    /// Found where the user's own variable says, so resumed there too; their key is not in the line.
    #[test]
    fn a_copied_command_line_resumes_where_the_user_keeps_the_sessions() {
        let (dir, engine, _) = engine_with_repo();
        let paths = engine.paths().clone();
        drop(engine);
        let program = dir.path().join("opencode");
        std::os::unix::fs::symlink("/bin/cat", &program).unwrap();
        let command = program.display().to_string();
        fs::write(paths.root().join("config.toml"), format!("[agents.opencode]\ncommand = {command:?}\n")).unwrap();
        duolo_core::process::remember(&command, &["--version".into()], "1.19.6");
        let kind = AgentKind("opencode".into());
        let other = paths.root().join("accounts/opencode/2");
        fs::create_dir_all(&other).unwrap();
        duolo_core::Settings::update(&paths.settings_file(), |settings| {
            let set = [("OPENCODE_DB", "/data/oc.db"), ("OPENAI_API_KEY", "sk-secret")];
            settings.agent_env.insert(kind.0.clone(), set.map(|(k, v)| (k.into(), v.into())).into());
        })
        .unwrap();
        let mut engine = Engine::open(paths).unwrap();
        engine.live.home = Home::With(vec![("HOME".into(), dir.path().join("user-home").into())]);
        engine.choose_account(&kind, &other.display().to_string()).unwrap();
        let line = resume_command(&Mutex::new(engine), dir.path(), &kind, "ses_1").unwrap();
        assert!(line.contains("OPENCODE_DB=/data/oc.db") && line.matches("OPENCODE_DB").count() == 1, "{line}");
        assert!(line.contains(&other.display().to_string()) && !line.contains("sk-secret"), "{line}");
    }

    /// Updated while Duolo runs: the account the agent last ran as had its conversations with the default one's.
    #[test]
    fn an_update_under_a_running_duolo_leaves_the_shared_session_behind() {
        let (dir, engine, project) = engine_with_repo();
        let paths = engine.paths().clone();
        drop(engine);
        let command = "cat".to_string();
        fs::write(paths.root().join("config.toml"), format!("[agents.opencode]\ncommand = {command:?}\n")).unwrap();
        let kind = AgentKind("opencode".into());
        let other = paths.root().join("accounts/opencode/2");
        fs::create_dir_all(&other).unwrap();
        let version = |version: &str| duolo_core::process::remember(&command, &["--version".into()], version);
        version("1.19.6");
        let mut engine = Engine::open(paths).unwrap();
        engine.live.home = Home::With(vec![("HOME".into(), dir.path().join("user-home").into())]);
        engine.choose_account(&kind, &other.display().to_string()).unwrap();
        let opts = TaskOptions { writer: Some(kind), ..Default::default() };
        let task = engine.create_task_with(&project, "Export orders", &opts).unwrap();
        let key = engine.writer_key(task).unwrap();
        engine.start_agent(key).unwrap();
        engine.set_session(key, "ses_old".into());
        engine.stop_agent(key);
        assert!(!engine.leaves_session(key), "1.x: the same database");
        version("2.0.0");
        assert!(engine.leaves_session(key), "in a database of its own now");
    }

    /// A task from before Duolo noted the account of a session: the record says which one it is in, whichever is chosen
    /// by now. Looked for without the engine's lock.
    #[test]
    fn a_session_of_an_account_not_noted_is_found_by_its_record() {
        let (dir, engine, project) = engine_with_repo();
        let paths = engine.paths().clone();
        drop(engine);
        let plugin = paths.agents().join("toy");
        fs::create_dir_all(&plugin).unwrap();
        let manifest = "schema = 1\nid = 'toy'\nname = 'Toy'\ncommand = 'cat'\n[account]\nhome_env = 'TOY_HOME'\n\
                        home = '~/.toy'\nown_sessions_since = '0.0.0'\n[transcript]\nformat = 'codex'\nhome = '.toy'\n\
                        home_env = 'TOY_HOME'\n";
        fs::write(plugin.join("agent.toml"), manifest).unwrap();
        let kind = AgentKind("toy".into());
        let mut engine = Engine::open(paths).unwrap();
        engine.live.home = Home::With(vec![("HOME".into(), dir.path().join("user-home").into())]);
        let other = engine.new_account_dir(&kind).unwrap();
        let opts = TaskOptions { writer: Some(kind.clone()), ..Default::default() };
        let task = engine.create_task_with(&project, "Export orders", &opts).unwrap();
        let key = engine.writer_key(task).unwrap();
        engine
            .update(|state| {
                let agent = state.task_mut(task).and_then(|t| t.agent_mut(key.agent)).unwrap();
                (agent.launched, agent.session) = (true, Some("ses-old".into()));
                Ok(())
            })
            .unwrap();
        let cwd = engine.state().task(task).unwrap().folder().to_path_buf();
        let engine = Mutex::new(engine);
        let noted = || lock(&engine).state().task(task).unwrap().agents[0].session_account.clone();
        let look = || {
            let before = crate::held::slow_calls();
            crate::ops::find_to_restart(&engine, key);
            assert_eq!(crate::held::slow_calls(), before, "looked for under the engine's lock");
        };
        look();
        assert_eq!(noted(), None, "no record anywhere: nothing is made up");

        let day = other.join("sessions/2020/01/01");
        fs::create_dir_all(&day).unwrap();
        let meta =
            serde_json::json!({"type": "session_meta", "payload": {"id": "ses-old", "cwd": cwd, "source": "cli"}});
        fs::write(day.join("rollout-2020-ses-old.jsonl"), format!("{meta}\n")).unwrap();
        look();
        assert_eq!(noted(), Some(other.display().to_string()));
        assert!(lock(&engine).leaves_session(key), "the default account can't open it");
        lock(&engine).choose_account(&kind, &other.display().to_string()).unwrap();
        assert!(!lock(&engine).leaves_session(key));
        // One it went on in since is not touched.
        lock(&engine).place_session(key, "ses-old", "").unwrap();
        assert_eq!(noted(), Some(other.display().to_string()));
    }

    /// The session is in the account it was read as: with another chosen since, it isn't resumed there.
    #[test]
    fn an_imported_session_belongs_to_the_account_it_was_read_as_even_after_a_start_failure() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, engine, project) = engine_with_repo();
        let root = engine.state().project(&project).unwrap().root.clone();
        let paths = engine.paths().clone();
        drop(engine);
        let opencode = dir.path().join("opencode");
        let list = serde_json::json!([{"id": "ses_old", "directory": root, "title": "Fix tax", "created": 1000}]);
        let script = format!("#!/bin/sh\ncase \"$*\" in *list*) echo '{list}';; *) echo \"args:$*\"; cat;; esac\n");
        fs::write(&opencode, script).unwrap();
        fs::set_permissions(&opencode, fs::Permissions::from_mode(0o755)).unwrap();
        let command = opencode.display().to_string();
        fs::write(dir.path().join("home/config.toml"), format!("[agents.opencode]\ncommand = {command:?}\n")).unwrap();
        duolo_core::process::remember(&command, &["--version".to_string()], "2.0.0");
        let mut engine = Engine::open(paths).unwrap();
        engine.set_agent_home(dir.path().join("user-home"));
        let kind = AgentKind("opencode".into());
        let second = dir.path().join("home/accounts/opencode/1");
        fs::create_dir_all(&second).unwrap();
        engine.choose_account(&kind, &second.display().to_string()).unwrap();
        let engine = Mutex::new(engine);
        let id = import_session(&engine, Some(&project), &root, &kind, "ses_old").unwrap();
        let mut engine = lock(&engine);
        let agent = |engine: &Engine| engine.state().task(id).unwrap().agents[0].clone();
        assert_eq!(agent(&engine).session_account, Some(second.display().to_string()));
        let key = engine.writer_key(id).unwrap();
        assert!(!engine.leaves_session(key));
        engine.choose_account(&kind, "").unwrap();
        assert!(engine.leaves_session(key));
        // A failed start in the new account must leave the imported session intact, including after reopening.
        fs::rename(&opencode, dir.path().join("offline")).unwrap();
        assert!(engine.start_agent(key).is_err());
        let old = agent(&engine);
        assert_eq!((old.session.as_deref(), old.imported, old.launched), (Some("ses_old"), true, true));
        assert_eq!(old.session_account, Some(second.display().to_string()));
        fs::rename(dir.path().join("offline"), &opencode).unwrap();
        engine.start_agent(key).unwrap();
        let now = agent(&engine);
        assert!(!now.imported && now.session.as_deref() != Some("ses_old"), "a new session: {now:?}");
        assert_eq!(now.session_account.as_deref(), Some(""));
        engine.stop_agent(key);
    }

    #[test]
    fn import_resumes_exactly_once_in_place_and_keeps_the_original_files() {
        let (dir, engine, project) = engine_with_repo();
        let root = engine.state().project(&project).unwrap().root.clone();
        let paths = engine.paths().clone();
        drop(engine);
        fs::write(
            dir.path().join("home/config.toml"),
            r#"
[agents.codex]
command = "sh"
args = ["-c", "echo \"$@\" >> started; exit 2", "agent"]
"#,
        )
        .unwrap();
        let mut engine = Engine::open(paths).unwrap();
        engine.set_project_setup(&project, Some("echo unwanted")).unwrap();
        engine.set_agent_home(dir.path().to_owned());
        let day = dir.path().join(".codex/sessions/2020/01/01");
        fs::create_dir_all(&day).unwrap();
        let file = day.join("rollout-2020-original.jsonl");
        let meta = serde_json::json!({"type":"session_meta","payload":{"id":"original","cwd":root,"source":"cli"}});
        let log = format!("{meta}\n")
            + r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"text":"Fix invoices"}]}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"Added tests"}]}}
"#;
        fs::write(&file, &log).unwrap();
        let kind = AgentKind("codex".into());
        let engine = Mutex::new(engine);
        let import = |id| import_session(&engine, Some(&project), &root, &kind, id);
        assert!(import("--last").is_err());
        assert!(import("not-found").is_err());
        assert!(import_session(&engine, Some(&project), dir.path(), &kind, "original").is_err());
        assert_eq!(listed(&engine, Some(&project), "codex"), [("original".to_string(), None)]);
        let id = import("original").unwrap();
        assert_eq!(import("original").unwrap(), id);
        // Still listed, with the task that resumes it: picking it opens that task.
        assert_eq!(listed(&engine, Some(&project), "codex"), [("original".to_string(), Some(id))]);
        let mut engine = lock(&engine);
        let t = engine.state().task(id).unwrap();
        assert!(t.in_place && t.branch.is_empty() && t.prompt.is_empty());
        assert_eq!(t.worktree, root);
        assert_eq!(t.title, "Fix invoices");
        assert_eq!(t.agents.len(), 1);
        assert!(engine.handoff_text(t, "Transfer").unwrap().contains("Added tests"));
        let key = engine.writer_key(id).unwrap();
        engine.start_agent(key).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while engine.session_mut(key).unwrap().poll_exit().is_none() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(engine.retry_failed_resumes().is_empty());
        let args = fs::read_to_string(root.join("started")).unwrap();
        assert!(args.contains("resume original") && !args.contains("Fix invoices"), "{args}");
        assert_eq!(engine.state().task(id).unwrap().agents[0].session.as_deref(), Some("original"));
        engine.close_task(id).unwrap();
        assert_eq!(fs::read_to_string(file).unwrap(), log);
        assert!(root.join("started").exists());
    }

    #[test]
    fn imported_task_queues_first_message_after_cli_handoff() {
        let (dir, engine, project) = engine_with_repo();
        let root = engine.state().project(&project).unwrap().root.clone();
        let paths = engine.paths().clone();
        drop(engine);
        fs::write(
            dir.path().join("home/config.toml"),
            r#"
[agents.codex]
command = "sh"
args = ["-c", "cat", "agent"]

[agents.claude]
command = "sh"
args = ["-c", "printf '\\033[?2004h> \\033]7501;state=idle\\033\\\\'; while IFS= read -r line; do printf '%s\\n' \"$line\" >> received; done", "agent"]
session_id_args = []
"#,
        )
        .unwrap();
        let mut engine = Engine::open(paths).unwrap();
        engine.set_agent_home(dir.path().to_owned());
        let day = dir.path().join(".codex/sessions/2020/01/01");
        fs::create_dir_all(&day).unwrap();
        let meta = serde_json::json!({"type":"session_meta","payload":{"id":"imp1","cwd":root,"source":"cli"}});
        let log = format!(
            "{meta}\n{{\"type\":\"response_item\",\"payload\":{{\"type\":\"message\",\"role\":\"user\",\"content\":[{{\"text\":\"Fix tax\"}}]}}}}\n"
        );
        fs::write(day.join("rollout-2020-imp1.jsonl"), log).unwrap();

        let engine = Mutex::new(engine);
        let id = import_session(&engine, Some(&project), &root, &AgentKind("codex".into()), "imp1").unwrap();
        let mut engine = lock(&engine);
        // Switching while the imported agent is not running leaves the new writer unlaunched (CLI handoff).
        let next = engine.switch_writer(id, AgentKind("claude".into())).unwrap();
        assert!(!engine.state().task(id).unwrap().agent(next.agent).unwrap().launched);
        engine.send_message(id, "Check edge case").unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            engine.poll_events();
            if fs::read_to_string(root.join("received")).is_ok_and(|s| s.contains("Check edge case")) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let received = fs::read_to_string(root.join("received")).unwrap_or_default();
        assert!(received.contains("Check edge case"), "queued message was lost: {received:?}");
        assert!(engine.state().task(id).unwrap().prompt.is_empty());
        engine.close_task(id).unwrap();
    }

    #[test]
    fn pinned_watcher_rebinds_after_session_start_clear_hook() {
        let (dir, engine, project) = engine_with_repo();
        let root = engine.state().project(&project).unwrap().root.clone();
        let paths = engine.paths().clone();
        drop(engine);

        let hook = dir.path().join("hook.sh");
        fs::write(&hook, "f=\"$DUOLO_HOOK_DIR/$(date +%s)$$-$1.json\"; cat > \"$f.tmp\" && mv \"$f.tmp\" \"$f\"\n")
            .unwrap();
        let script = format!(
            "printf '%s' '{{\"hook_event_name\":\"SessionStart\",\"session_id\":\"new-2\",\"source\":\"clear\"}}' | sh {} 1; cat",
            hook.display()
        );
        fs::write(
            dir.path().join("home/config.toml"),
            format!(
                "[agents.claude]\ncommand = \"sh\"\nargs = [\"-c\", {script:?}, \"agent\"]\nsession_id_args = []\n"
            ),
        )
        .unwrap();
        duolo_core::process::remember("sh", &["--version".to_string()], "2.1.300 (Claude Code)");

        let mut engine = Engine::open(paths).unwrap();
        engine.set_agent_home(dir.path().to_owned());
        engine.set_hook_program(hook);

        let folder_name = root.display().to_string().replace(['/', '\\', '_', '.'], "-");
        let sessions_dir = dir.path().join(".claude/projects").join(&folder_name);
        fs::create_dir_all(&sessions_dir).unwrap();
        let old_file = sessions_dir.join("old-1.jsonl");
        let old_line = serde_json::json!({"cwd": root, "type": "user", "message": {"content": "Old task"}});
        fs::write(&old_file, format!("{old_line}\n")).unwrap();

        let engine = Mutex::new(engine);
        let id = import_session(&engine, Some(&project), &root, &AgentKind("claude".into()), "old-1").unwrap();
        let mut engine = lock(&engine);
        let key = engine.writer_key(id).unwrap();
        engine.start_agent(key).unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            engine.poll_events();
            if engine.state().task(id).unwrap().agents[0].session.as_deref() == Some("new-2") {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(engine.state().task(id).unwrap().agents[0].session.as_deref(), Some("new-2"));

        // Polling again must not write the old pinned id back over the cleared session id.
        for _ in 0..3 {
            std::thread::sleep(Duration::from_millis(30));
            engine.poll_events();
            assert_eq!(engine.state().task(id).unwrap().agents[0].session.as_deref(), Some("new-2"));
        }

        // Writing a new entry to the cleared session file must be picked up by the rebound watcher.
        let new_line = serde_json::json!({
            "cwd": root,
            "timestamp": "2099-01-01T00:00:00Z",
            "type": "assistant",
            "message": {"content": [{"type": "text", "text": "Fresh after clear"}]}
        });
        fs::write(sessions_dir.join("new-2.jsonl"), format!("{new_line}\n")).unwrap();

        let mut saw_fresh = false;
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if engine.poll_events().iter().any(|e| {
                matches!(&e.kind, EventKind::Message { speaker: Speaker::Agent, text, .. } if text == "Fresh after clear")
            }) {
                saw_fresh = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(saw_fresh, "rebound watcher should read messages from the cleared session");
        assert_eq!(engine.state().task(id).unwrap().agents[0].session.as_deref(), Some("new-2"));
        engine.close_task(id).unwrap();
    }

    #[test]
    fn import_in_sub_repo_keeps_repo_and_trusts_that_folder() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("shop");
        let api = workspace.join("api");
        let web = workspace.join("web");
        for repo in [&api, &web] {
            fs::create_dir_all(repo).unwrap();
            let status = std::process::Command::new("git").args(["init", "-q"]).current_dir(repo).status().unwrap();
            assert!(status.success());
        }
        fs::create_dir_all(dir.path().join("home")).unwrap();
        fs::write(
            dir.path().join("home/config.toml"),
            "[agents.codex]\ncommand = \"sh\"\nargs = [\"-c\", \"cat\", \"agent\"]\n",
        )
        .unwrap();
        let mut engine = Engine::open(duolo_core::Paths::at(dir.path().join("home"))).unwrap();
        engine.set_agent_home(dir.path().to_owned());
        let project = engine.add_project(&workspace).unwrap();

        let day = dir.path().join(".codex/sessions/2021/02/03");
        fs::create_dir_all(&day).unwrap();
        let meta = serde_json::json!({"type":"session_meta","payload":{"id":"sub-1","cwd":api,"source":"cli"}});
        let log = format!(
            "{meta}\n{{\"type\":\"response_item\",\"payload\":{{\"type\":\"message\",\"role\":\"user\",\"content\":[{{\"text\":\"Fix api\"}}]}}}}\n"
        );
        fs::write(day.join("rollout-2021-sub-1.jsonl"), log).unwrap();
        // A session in a folder that isn't a project.
        let elsewhere = dir.path().join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        let meta = serde_json::json!({"type":"session_meta","payload":{"id":"out-1","cwd":elsewhere,"source":"cli"}});
        fs::write(day.join("rollout-2021-out-1.jsonl"), format!("{meta}\n")).unwrap();
        let meta = serde_json::json!({"type":"session_meta","payload":{"id":"top-1","cwd":"/","source":"cli"}});
        fs::write(day.join("rollout-2021-top-1.jsonl"), format!("{meta}\n")).unwrap();

        let engine = Mutex::new(engine);
        let codex = AgentKind("codex".into());
        let history = session_history(&engine, None, &codex, false).unwrap();
        let rows: Vec<_> =
            history.rows.iter().map(|r| (r.session.id.as_str(), r.project.as_ref(), r.repo.as_deref())).collect();
        assert_eq!(rows.len(), 3, "{rows:?}");
        assert!(rows.contains(&("sub-1", Some(&project), Some(api.as_path()))));
        // A session in a folder that isn't a project is listed too: resuming it adds the folder as a project.
        assert!(rows.contains(&("out-1", None, None)));
        assert!(history.rows.iter().find(|r| r.session.id == "out-1").unwrap().session.empty);
        assert_eq!(session_history(&engine, Some(&project), &codex, false).unwrap().rows.len(), 1);
        let only_one = session_history(&engine, None, &codex, false).unwrap();
        assert!(!only_one.more);

        let out = import_session(&engine, None, &elsewhere, &codex, "out-1").unwrap();
        {
            let engine = lock(&engine);
            let task = engine.state().task(out).unwrap();
            let added = engine.state().project(&task.project).unwrap();
            assert!(same_folder(&added.root, &elsewhere) && same_folder(&task.worktree, &elsewhere));
        }
        assert_eq!(import_session(&engine, None, &elsewhere, &codex, "out-1").unwrap(), out);
        let listed = session_history(&engine, None, &codex, false).unwrap();
        let row = listed.rows.iter().find(|r| r.session.id == "out-1").unwrap();
        assert!(row.project.is_some() && row.task == Some(out));
        // The top of the drive is too much to add as a project.
        let err = import_session(&engine, None, Path::new("/"), &codex, "top-1").unwrap_err();
        assert!(matches!(err.downcast_ref::<UserError>(), Some(UserError::ProjectTooBroad { .. })), "{err}");
        // A session's details and resume command need its folder to be there.
        assert!(session_preview(&engine, &api, &codex, "sub-1").unwrap().contains(&(true, "Fix api".to_string())));
        assert!(resume_command(&engine, &api, &codex, "sub-1").unwrap().ends_with("resume sub-1"));
        let gone = dir.path().join("gone");
        assert!(session_preview(&engine, &gone, &codex, "sub-1").is_err());
        assert!(resume_command(&engine, &gone, &codex, "sub-1").is_err());
        let id = import_session(&engine, None, &api, &codex, "sub-1").unwrap();
        let mut engine = lock(&engine);
        let task = engine.state().task(id).unwrap().clone();
        assert!(task.in_place);
        assert_eq!(task.worktree, api);
        assert_eq!(task.repo.as_deref(), Some(api.as_path()));

        let key = engine.writer_key(id).unwrap();
        engine.start_agent(key).unwrap();
        let trust_cfg = fs::read_to_string(dir.path().join(".codex/config.toml")).unwrap();
        assert!(trust_cfg.contains(&api.display().to_string()), "should trust sub-repo: {trust_cfg}");
        assert!(
            !trust_cfg.contains(&format!("[projects.{:?}]", workspace.display().to_string())),
            "should not trust parent root instead of sub-repo: {trust_cfg}"
        );
        fs::write(api.join("keep.txt"), "keep").unwrap();
        engine.close_task(id).unwrap();
        assert!(api.join("keep.txt").exists());
    }

    #[test]
    fn a_linked_project_folder_says_where_in_it_and_review_copies_are_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().canonicalize().unwrap().join("shop");
        let api = real.join("api");
        // Not a repository itself (a repository is added by its real path); one is nested in it.
        fs::create_dir_all(&api).unwrap();
        let status = std::process::Command::new("git").args(["init", "-q"]).current_dir(&api).status().unwrap();
        assert!(status.success());
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        fs::create_dir_all(dir.path().join("home")).unwrap();
        fs::write(dir.path().join("home/config.toml"), "[agents.codex]\ncommand = \"sh\"\n").unwrap();
        let paths = duolo_core::Paths::at(dir.path().join("home"));
        let review = paths.reviews().join("1-copy");
        fs::create_dir_all(&review).unwrap();
        let mut engine = Engine::open(paths).unwrap();
        engine.set_agent_home(dir.path().to_owned());
        let project = engine.add_project(&link).unwrap();
        assert!(same_folder(&engine.state().project(&project).unwrap().root, &link), "kept as linked");

        // Recorded by the real path, as an agent that resolves its folder does.
        let day = dir.path().join(".codex/sessions/2021/02/03");
        fs::create_dir_all(&day).unwrap();
        for (id, cwd) in [("root-1", &real), ("api-1", &api), ("review-1", &review)] {
            let meta = serde_json::json!({"type":"session_meta","payload":{"id":id,"cwd":cwd,"source":"cli"}});
            fs::write(day.join(format!("rollout-2021-{id}.jsonl")), format!("{meta}\n")).unwrap();
        }

        let engine = Mutex::new(engine);
        let history = session_history(&engine, None, &AgentKind("codex".into()), false).unwrap();
        let mut rows: Vec<_> = history
            .rows
            .iter()
            .map(|r| (r.session.id.as_str(), r.project.as_ref(), r.inside.to_str().unwrap(), r.repo.is_some()))
            .collect();
        rows.sort();
        // Where in the project is counted from the real path; Duolo's review copies aren't listed.
        assert_eq!(rows, [("api-1", Some(&project), "api", true), ("root-1", Some(&project), "", false)]);
    }

    #[test]
    fn same_session_id_in_different_folders_imports_independently_and_missing_pi_record_refuses_start() {
        let dir = tempfile::tempdir().unwrap();
        let shop_a = dir.path().join("shop-a");
        let shop_b = dir.path().join("shop-b");
        fs::create_dir_all(&shop_a).unwrap();
        fs::create_dir_all(&shop_b).unwrap();
        fs::create_dir_all(dir.path().join("home")).unwrap();
        fs::write(
            dir.path().join("home/config.toml"),
            "[agents.pi]\ncommand = \"sh\"\nargs = [\"-c\", \"echo spawned >> spawned; cat\", \"agent\"]\n",
        )
        .unwrap();
        let mut engine = Engine::open(duolo_core::Paths::at(dir.path().join("home"))).unwrap();
        engine.set_agent_home(dir.path().to_owned());
        let proj_a = engine.add_project(&shop_a).unwrap();
        let proj_b = engine.add_project(&shop_b).unwrap();

        let write_pi = |folder: &Path, title: &str| -> PathBuf {
            let trimmed = folder.display().to_string();
            let dir_name = format!("--{}--", trimmed.trim_start_matches(['/', '\\']).replace(['/', '\\', ':'], "-"));
            let file = dir.path().join(".pi/agent/sessions").join(dir_name).join("1700_billing.jsonl");
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            let head = serde_json::json!({"type":"session","id":"billing","cwd":folder});
            let msg = serde_json::json!({"type":"message","message":{"role":"user","content":title}});
            fs::write(&file, format!("{head}\n{msg}\n")).unwrap();
            file
        };
        let file_a = write_pi(&shop_a, "Billing A");
        let _file_b = write_pi(&shop_b, "Billing B");

        let pi = AgentKind("pi".into());
        let engine = Mutex::new(engine);
        let task_a = import_session(&engine, Some(&proj_a), &shop_a, &pi, "billing").unwrap();
        // Same session id in another folder must still be listed and import into its own task.
        assert_eq!(listed(&engine, Some(&proj_b), "pi"), [("billing".to_string(), None)]);
        let all = session_history(&engine, None, &pi, false).unwrap();
        let mut found: Vec<_> = all.rows.iter().map(|r| (r.project.as_ref(), r.task)).collect();
        found.sort();
        let mut want = vec![(Some(&proj_a), Some(task_a)), (Some(&proj_b), None)];
        want.sort();
        assert_eq!(found, want);
        let task_b = import_session(&engine, None, &shop_b, &pi, "billing").unwrap();
        assert_ne!(task_a, task_b);

        // Removing Pi's record must refuse starting instead of silently creating a fresh session via `--session-id`.
        fs::remove_file(&file_a).unwrap();
        let mut engine = lock(&engine);
        let key_a = engine.writer_key(task_a).unwrap();
        let err = engine.start_agent(key_a).unwrap_err();
        assert_eq!(err.downcast_ref::<UserError>(), Some(&UserError::SessionUnavailable));
        assert!(!shop_a.join("spawned").exists());
    }

    #[test]
    fn history_and_import_enforce_minimum_version() {
        use std::os::unix::fs::PermissionsExt;

        let (dir, engine, project) = engine_with_repo();
        let root = engine.state().project(&project).unwrap().root.clone();
        let paths = engine.paths().clone();
        drop(engine);

        let old_cli = dir.path().join("old-codex");
        fs::write(&old_cli, "#!/bin/sh\necho 'codex-cli 0.10.0'\n").unwrap();
        let mut perms = fs::metadata(&old_cli).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&old_cli, perms).unwrap();

        fs::write(
            dir.path().join("home/config.toml"),
            format!("[agents.codex]\ncommand = {:?}\n", old_cli.display().to_string()),
        )
        .unwrap();
        let mut engine = Engine::open(paths).unwrap();
        engine.set_agent_home(dir.path().to_owned());

        let day = dir.path().join(".codex/sessions/2020/01/01");
        fs::create_dir_all(&day).unwrap();
        let meta = serde_json::json!({"type":"session_meta","payload":{"id":"v1","cwd":root,"source":"cli"}});
        fs::write(day.join("rollout-2020-v1.jsonl"), format!("{meta}\n")).unwrap();

        let checks = crate::check_environment(engine.config(), engine.agents(), &engine.chosen_accounts().read());
        assert!(!checks.iter().find(|c| c.agent == "codex").unwrap().ok);

        let engine = Mutex::new(engine);
        assert!(!history_agents(&engine).iter().any(|(id, _)| id == "codex"));
        let codex = AgentKind("codex".into());
        let err = session_history(&engine, Some(&project), &codex, false).unwrap_err();
        assert_eq!(err.downcast_ref::<UserError>(), Some(&UserError::SessionUnavailable));
        let err = import_session(&engine, Some(&project), &root, &codex, "v1").unwrap_err();
        assert_eq!(err.downcast_ref::<UserError>(), Some(&UserError::SessionUnavailable));
        // Its details and resume command are checked the same way.
        let err = session_preview(&engine, &root, &codex, "v1").unwrap_err();
        assert_eq!(err.downcast_ref::<UserError>(), Some(&UserError::SessionUnavailable));
        let err = resume_command(&engine, &root, &codex, "v1").unwrap_err();
        assert_eq!(err.downcast_ref::<UserError>(), Some(&UserError::SessionUnavailable));
    }
}
