//! Terminals that outlive Duolo (docs/design/agents-outlive-app.md): a small process of its own, the holder, runs the
//! agents' programs and holds their pseudo terminals. The app is connected to it once per terminal; when it quits,
//! restarts or crashes the agents go on, and the next one picks the terminals up where they are.
//!
//! The holder knows nothing of tasks: it keeps a `label` with each terminal for whoever lists them. It answers what a
//! program asks of its terminal while nobody is connected, remembers what was printed, and ends once it holds nothing
//! and nobody uses it.
//!
//! Each version of Duolo starts a holder of its own and leaves those of earlier ones alone until their last terminal
//! ends, so they are talked to by later versions: [`wire`] is only ever added to.

mod client;
mod server;
mod wire;

pub(crate) use client::Link;
pub use client::{Holder, Kept};
pub use server::run;
pub(crate) use wire::{
    frame, json_frame, receive, Ended, Launch, Opened, Resize, EXIT, INPUT, NOTE, OUTPUT, PAST, RESIZE, STOP, WRITTEN,
};

/// The first argument of a process that is a holder. The socket's path and the build follow.
pub const HOLD_ARG: &str = "__hold";

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::time::{Duration, Instant};

    use serde_json::json;

    use super::*;
    use crate::{Reported, Rules, Session, SessionSpec, Size};

    /// A holder in this process, as `Holder::open` finds one already running.
    fn holder(root: &Path, build: &str) -> Holder {
        std::fs::create_dir_all(root.join("run")).unwrap();
        server::serve_for_test(&root.join("run").join(format!("hold-{build}.sock")), build);
        Holder::open(root, Path::new("/nonexistent"), build, &root.join("log")).unwrap()
    }

    fn spec(script: &str) -> SessionSpec {
        SessionSpec {
            program: "sh".into(),
            args: vec!["-c".into(), script.into()],
            cwd: std::env::temp_dir(),
            env: vec![("GREETING".into(), "hello".into())],
            env_remove: vec!["HOME".into()],
            size: Size::new(10, 40),
            rules: Rules::default(),
            on_output: None,
        }
    }

    #[track_caller]
    fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < deadline, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn screen(session: &Session) -> String {
        session.with_screen(|s| s.contents())
    }

    fn alive(pid: u32) -> bool {
        let table = std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().unwrap();
        let state = String::from_utf8_lossy(&table.stdout).trim().to_string();
        !state.is_empty() && !state.starts_with('Z')
    }

    #[test]
    fn a_terminal_left_goes_on_and_is_picked_up_where_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let holder = holder(dir.path(), "one");
        let script = "echo \"$GREETING:${HOME-none}\"; while read line; do echo \"got $line\"; done";
        let mut first = Session::spawn_held(spec(script), &holder, json!({ "task": 7 })).unwrap();
        wait_until("the greeting", || screen(&first).contains("hello:none"));
        first.write(b"a\n").unwrap();
        wait_until("a", || screen(&first).contains("got a"));
        wait_until("all written", || first.written());
        let pid = first.pid().unwrap();
        assert!(first.is_held() && Kept::all(dir.path())[0].is_attached());

        first.leave();
        let kept = || Kept::all(dir.path()).into_iter().next().unwrap();
        wait_until("nobody attached", || !kept().is_attached());
        assert!(kept().is_running() && kept().away_since().is_some());
        assert_eq!(kept().label(), &json!({ "task": 7 }));

        let mut second = Session::attach_held(&kept(), Rules::default(), None).unwrap();
        assert_eq!((second.pid(), second.size()), (Some(pid), Size::new(10, 40)));
        wait_until("what was there", || screen(&second).contains("got a"));
        second.write(b"b\n").unwrap();
        wait_until("b", || screen(&second).contains("got b"));
        assert_eq!(screen(&second).matches("got a").count(), 1);

        second.stop();
        assert!(second.poll_exit().is_some() && !alive(pid));
        assert!(Kept::all(dir.path()).is_empty());
    }

    #[test]
    fn dropping_a_session_ends_the_program_and_what_it_started() {
        let dir = tempfile::tempdir().unwrap();
        let holder = holder(dir.path(), "one");
        let session = Session::spawn_held(spec("sleep 300 & echo \"pid $!\"; wait"), &holder, json!(null)).unwrap();
        wait_until("the child", || screen(&session).contains("pid "));
        let child: u32 = screen(&session).split("pid ").nth(1).unwrap().trim().parse().unwrap();
        drop(session);
        wait_until("both gone", || !alive(child) && Kept::all(dir.path()).is_empty());
    }

    #[test]
    fn how_a_program_ended_while_nobody_looked_is_known_after() {
        let dir = tempfile::tempdir().unwrap();
        let holder = holder(dir.path(), "one");
        let session = Session::spawn_held(spec("echo going; sleep 0.5; echo done; exit 3"), &holder, json!(1)).unwrap();
        wait_until("it runs", || screen(&session).contains("going"));
        session.leave();
        wait_until("it ends", || Kept::all(dir.path()).iter().all(|kept| !kept.is_running()));
        let mut later = Session::attach_held(&Kept::all(dir.path())[0], Rules::default(), None).unwrap();
        wait_until("the exit", || later.poll_exit().is_some());
        assert_eq!(later.poll_exit().unwrap().code, 3);
        assert!(screen(&later).contains("done"));
        drop(later);
        wait_until("forgotten once told", || Kept::all(dir.path()).is_empty());
    }

    #[test]
    fn reports_are_answered_and_kept_while_nobody_is_connected() {
        let dir = tempfile::tempdir().unwrap();
        let holder = holder(dir.path(), "one");
        // Asks whether the terminal knows OSC 7501 only once the app has gone, and reports when told it does.
        let script = "stty raw -echo; printf ready; sleep 0.5; printf '\\033]7501;?\\033\\\\'; head -c 9 >/dev/null; \
                      printf '\\033]7501;state=working:app=t\\033\\\\'; sleep 30";
        let session = Session::spawn_held(spec(script), &holder, json!(1)).unwrap();
        wait_until("it runs", || screen(&session).contains("ready"));
        session.leave();
        std::thread::sleep(Duration::from_millis(900));
        let later = Session::attach_held(&Kept::all(dir.path())[0], Rules::default(), None).unwrap();
        assert_eq!((later.reported(), later.working_reports()), (Some(Reported::Working), 1));
        // Known from the agent's hooks, which are read only once.
        later.set_turn_over(true);
        assert_eq!(later.reported(), Some(Reported::Done));
        wait_until("written", || later.written());
        later.leave();
        let mut last = Session::attach_held(&Kept::all(dir.path())[0], Rules::default(), None).unwrap();
        assert_eq!(last.reported(), Some(Reported::Done));
        last.stop();
    }

    #[test]
    fn more_output_than_is_kept_still_shows_the_latest_screen() {
        let dir = tempfile::tempdir().unwrap();
        let holder = holder(dir.path(), "one");
        let script = "printf '\\033]2;busy\\007'; seq 1 40000; printf 'the end'; sleep 30";
        let session = Session::spawn_held(spec(script), &holder, json!(1)).unwrap();
        wait_until("all of it", || screen(&session).contains("the end"));
        session.leave();
        let mut later = Session::attach_held(&Kept::all(dir.path())[0], Rules::default(), None).unwrap();
        wait_until("the end again", || screen(&later).contains("39999\n40000\nthe end"));
        later.stop();
    }

    #[test]
    fn a_program_that_is_not_there_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let holder = holder(dir.path(), "one");
        let spec = SessionSpec { program: "/nonexistent/agent".into(), ..spec("") };
        let err = Session::spawn_held(spec, &holder, json!(1)).unwrap_err();
        assert!(matches!(err.downcast_ref(), Some(duolo_core::UserError::CommandNotFound { .. })), "{err:#}");
        assert!(Kept::all(dir.path()).is_empty());
    }

    #[test]
    fn an_app_that_comes_later_takes_over_and_can_end_them_all() {
        let dir = tempfile::tempdir().unwrap();
        let holder = holder(dir.path(), "one");
        let mut first = Session::spawn_held(spec("printf hi; sleep 300"), &holder, json!(1)).unwrap();
        wait_until("it runs", || screen(&first).contains("hi"));
        let pid = first.pid().unwrap();
        let second = Session::attach_held(&Kept::all(dir.path())[0], Rules::default(), None).unwrap();
        wait_until("the first is let go", || first.poll_exit().is_some());
        drop(first);
        std::thread::sleep(Duration::from_millis(100));
        assert!(alive(pid), "dropping one that lost it ends nothing");
        Kept::end(&Kept::all(dir.path()));
        assert!(!alive(pid) && Kept::all(dir.path()).is_empty());
        drop(second);
    }

    /// Another version of Duolo has its own; the old one ends once nothing runs in it and nobody uses it.
    #[test]
    fn each_build_has_a_holder_and_an_unused_one_ends() {
        let dir = tempfile::tempdir().unwrap();
        let (old, new) = (holder(dir.path(), "old"), holder(dir.path(), "new"));
        let mut session = Session::spawn_held(spec("sleep 300"), &old, json!(1)).unwrap();
        let sockets = || std::fs::read_dir(dir.path().join("run")).unwrap().count();
        drop(old);
        std::thread::sleep(Duration::from_millis(900));
        assert_eq!(sockets(), 2, "it still has a program running");
        session.stop();
        drop(session);
        wait_until("the old one ends", || sockets() == 1);
        assert!(!new.is_gone());
    }
}
