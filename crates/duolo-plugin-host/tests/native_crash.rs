//! A built-in plugin whose own process crashes. Apart from the other tests: the records of errors are the whole process's.
#![cfg(unix)]

use std::sync::Arc;
use std::time::{Duration, Instant};

use duolo_core::Paths;
use duolo_plugin_api::protocol::CommandRunParams;
use duolo_plugin_api::{Command, CommandResult, NativeEntry, Overview, TaskEvent, TaskId};
use duolo_plugin_host::{Desk, Host, HostOptions};

struct NoDesk;

impl Desk for NoDesk {
    fn overview(&self) -> Overview {
        Overview::default()
    }

    fn events_since(&self, _: TaskId, _: u64) -> Vec<TaskEvent> {
        Vec::new()
    }

    fn execute(&self, _: &str, _: Command) -> CommandResult {
        CommandResult::default()
    }

    fn notify(&self, _: &str, _: &str, _: Option<TaskId>) {}
}

const MANIFEST: &str = r#"schema = 1
id = "test.echo"
name = "Echo"
version = "1.0.0"
execution = "program"
capabilities = ["task:read"]
"#;

fn eventually(mut check: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if check() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

/// A library that crashes takes the plugin's process along: what is left to go by is how it ended and what it said it was
/// at.
#[test]
fn a_crash_of_its_own_process_is_recorded_with_what_it_was_at() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempfile::tempdir().unwrap();
    let program = root.path().join("plugin.sh");
    let script = r#"#!/bin/sh
while read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"initialize"'*) echo "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"commands\":[],\"hooks\":[],\"events\":[]}}" ;;
    *command/run*) printf '\001doing +duckdb\n\001doing -duckdb\n\001doing +oracle\n' >&2; kill -SEGV $$ ;;
  esac
done
"#;
    std::fs::write(&program, script).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let paths = Paths::at(root.path().join("duolo"));
    duolo_core::errors::install(&paths, duolo_core::errors::Program::App);
    let entry = NativeEntry {
        id: "test.echo".into(),
        manifest: Some(MANIFEST),
        make: Arc::new(|| unreachable!("it runs in its own process")),
        own_process: true,
    };
    let options = HostOptions { natives: vec![entry], native_program: Some(program), ..HostOptions::default() };
    let query = CommandRunParams { command: "query".into(), task: None, agent: None, args: vec![] };
    let host = Host::start(paths.clone(), Arc::new(NoDesk), options);
    assert!(host.run_command("test.echo", query).is_err());
    let log = || host.log_tail("test.echo", 50).join("\n");
    assert!(eventually(|| log().contains("crashed (exited): exit=signal_11, ")), "{}", log());
    assert!(!log().contains("doing +"), "not a line of its log: {}", log());
    let read = || std::fs::read_to_string(paths.logs().join(duolo_core::errors::FILE)).unwrap_or_default();
    assert!(eventually(|| read().contains(r#""doing":"oracle""#)), "{}", read());
    let records = read();
    assert!(records.contains(r#""cause":"crashed.exited""#) && records.contains(r#""exit":"signal_11""#), "{records}");
    host.shutdown();
}

/// One that dies as it starts tells how each time, and is turned off after the fifth, not started once more.
#[test]
fn a_crash_as_it_starts_is_told_each_time_until_it_is_turned_off() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempfile::tempdir().unwrap();
    let program = root.path().join("plugin.sh");
    std::fs::write(&program, "#!/bin/sh\nread -r line\nprintf '\\001doing +duckdb\\n' >&2\nexit 3\n").unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let manifest: &str = Box::leak(MANIFEST.replace("test.echo", "test.start").into_boxed_str());
    let entry = NativeEntry {
        id: "test.start".into(),
        // The records of errors are kept once for each plugin.
        manifest: Some(manifest),
        make: Arc::new(|| unreachable!("it runs in its own process")),
        own_process: true,
    };
    let backoff = Duration::from_millis(1);
    let options =
        HostOptions { natives: vec![entry], native_program: Some(program), backoff, ..HostOptions::default() };
    let host = Host::start(Paths::at(root.path().join("duolo")), Arc::new(NoDesk), options);
    let query = CommandRunParams { command: "query".into(), task: None, agent: None, args: vec![] };
    let log = || host.log_tail("test.start", 200).join("\n");
    assert!(
        eventually(|| {
            let _ = host.run_command("test.start", query.clone());
            log().contains("turned off")
        }),
        "{}",
        log()
    );
    let log = log();
    let told: Vec<&str> = log.lines().filter(|line| line.contains("crashed (exited)")).collect();
    assert_eq!(told.len(), 5, "{log}");
    for line in told {
        assert!(
            line.contains("exit=3") && line.contains("method=initialize") && line.contains("doing=duckdb"),
            "{log}"
        );
    }
    host.shutdown();
}
