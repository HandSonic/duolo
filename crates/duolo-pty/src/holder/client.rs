//! The app's side (see the module above).

use std::io;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use duolo_core::private_dir::{private_dir, short_dir, SOCKET_PATH_MAX};
use duolo_core::UserError;
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::wire::{self, Ask, Launch, Listed, Opened, Refusal, Status};
use super::HOLD_ARG;

/// How long a holder has to answer: it only looks at what it has in memory, or starts a program.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);
/// The same while the app starts, with the window waiting.
const LIST_TIMEOUT: Duration = Duration::from_secs(2);
/// Ending agents: each has a moment to save its session.
const END_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a new holder has until it listens.
const START_TIMEOUT: Duration = Duration::from_secs(10);
/// Length of a socket's name in the data folder: `hold-1a2b3c4d.sock`.
const NAME_LEN: usize = 18;

/// The holder this version of Duolo has new terminals held by.
#[derive(Debug)]
pub struct Holder {
    socket: PathBuf,
    /// Keeps it there while this app runs.
    in_use: UnixStream,
}

/// A terminal a holder has, of this or an earlier run of Duolo.
#[derive(Debug, Clone)]
pub struct Kept {
    socket: PathBuf,
    terminal: Listed,
}

/// Where the sockets of data folder `root` are, and how their names begin.
fn place(root: &Path) -> io::Result<(PathBuf, String)> {
    let dir = root.join("run");
    private_dir(&dir)?;
    if dir.as_os_str().len() + 1 + NAME_LEN <= SOCKET_PATH_MAX {
        return Ok((dir, "hold-".into()));
    }
    // FNV-1a, to tell data folders apart where they share a folder.
    let hash = dir
        .as_os_str()
        .as_encoded_bytes()
        .iter()
        .fold(0x811c_9dc5_u32, |hash, byte| (hash ^ u32::from(*byte)).wrapping_mul(0x0100_0193));
    Ok((short_dir(&dir)?, format!("hold-{hash:08x}-")))
}

/// The holders there are, each with what it has. Sockets nobody listens on any more are removed.
fn holders(root: &Path) -> Vec<(PathBuf, Status)> {
    let Ok((dir, prefix)) = place(root) else { return Vec::new() };
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if !entry.file_name().to_str().is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".sock")) {
            continue;
        }
        let socket = entry.path();
        match UnixStream::connect(&socket) {
            Ok(mut stream) => match ask(&mut stream, &Ask::Status, LIST_TIMEOUT) {
                Ok(status) => found.push((socket, status)),
                Err(err) => eprintln!("holder {}: {err:#}", socket.display()),
            },
            Err(err) if err.kind() == io::ErrorKind::ConnectionRefused => {
                let _ = std::fs::remove_file(&socket);
            }
            Err(err) => eprintln!("holder {}: {err}", socket.display()),
        }
    }
    found
}

fn ask<T: DeserializeOwned>(stream: &mut UnixStream, ask: &Ask, timeout: Duration) -> Result<T> {
    use io::Write;
    stream.set_write_timeout(Some(timeout))?;
    stream.set_read_timeout(Some(timeout))?;
    stream.write_all(&wire::json_frame(wire::ASK, ask)?)?;
    let (kind, body) = wire::receive(stream)?;
    anyhow::ensure!(kind == wire::ANSWER, "unexpected answer");
    let answer: Result<T, Refusal> = serde_json::from_slice(&body)?;
    // Fails on a connection that ended with its answer, as after `Ask::Status`; the next use of it tells.
    let _ = stream.set_read_timeout(None);
    let _ = stream.set_write_timeout(None);
    answer.map_err(|refused| anyhow::Error::new(Refused(refused)))
}

#[derive(Debug)]
struct Refused(Refusal);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0.message)
    }
}

impl std::error::Error for Refused {}

impl Holder {
    /// The holder of this build for data folder `root`, started when there is none: `program` is Duolo, which is one
    /// when its first argument is [`HOLD_ARG`]. What it has to say goes to `log`. Takes a moment.
    pub fn open(root: &Path, program: &Path, build: &str, log: &Path) -> Result<Self> {
        for (socket, status) in holders(root) {
            if status.build == build {
                if let Ok(holder) = Self::using(socket) {
                    return Ok(holder);
                }
            }
        }
        let (dir, prefix) = place(root)?;
        let socket = dir.join(format!("{prefix}{}.sock", &uuid::Uuid::new_v4().simple().to_string()[..8]));
        if let Some(dir) = log.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let log = std::fs::OpenOptions::new().create(true).append(true).open(log)?;
        let mut cmd = duolo_core::process::command(program);
        cmd.arg(HOLD_ARG).arg(&socket).arg(build).current_dir(duolo_core::process::home_dir());
        cmd.stdin(Stdio::null()).stdout(log.try_clone()?).stderr(log);
        let mut child = cmd.spawn().context("cannot start the holder")?;
        let deadline = Instant::now() + START_TIMEOUT;
        loop {
            if let Ok(holder) = Self::using(socket.clone()) {
                // Reaped when it ends before this app does.
                thread::spawn(move || child.wait());
                return Ok(holder);
            }
            if let Some(status) = child.try_wait()? {
                anyhow::bail!("the holder ended ({status})");
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                anyhow::bail!("the holder didn't start");
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    fn using(socket: PathBuf) -> Result<Self> {
        let mut in_use = UnixStream::connect(&socket)?;
        ask::<()>(&mut in_use, &Ask::Use, ANSWER_TIMEOUT)?;
        Ok(Self { socket, in_use })
    }

    /// It is gone (it crashed, or was killed), and its terminals with it.
    pub fn is_gone(&self) -> bool {
        use std::os::fd::AsRawFd;
        // It never writes on this connection, so there is something to read only at its end.
        let mut poll = libc::pollfd { fd: self.in_use.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        // SAFETY: one descriptor, open as long as `self`; it returns at once.
        #[allow(unsafe_code)]
        let ready = unsafe { libc::poll(&mut poll, 1, 0) };
        ready > 0
    }

    pub(crate) fn start(&self, launch: Launch) -> Result<(UnixStream, Opened)> {
        use io::Write;
        let program = launch.argv.first().cloned().unwrap_or_default();
        let mut stream = UnixStream::connect(&self.socket)?;
        let opened = ask(&mut stream, &Ask::Start(launch), ANSWER_TIMEOUT).map_err(|err| match err.downcast_ref() {
            Some(Refused(refusal)) if refusal.not_found => UserError::CommandNotFound { program }.into(),
            _ => err,
        })?;
        stream.write_all(&wire::frame(wire::TAKEN, &[]))?;
        Ok((stream, opened))
    }
}

impl Kept {
    /// What the holders of data folder `root` have.
    pub fn all(root: &Path) -> Vec<Self> {
        holders(root)
            .into_iter()
            .flat_map(|(socket, status)| {
                status.terminals.into_iter().map(move |terminal| Self { socket: socket.clone(), terminal })
            })
            .collect()
    }

    /// What it was started with (see `Session::spawn_held`).
    pub fn label(&self) -> &Value {
        &self.terminal.label
    }

    pub fn is_running(&self) -> bool {
        self.terminal.running
    }

    /// An app is connected to it.
    pub fn is_attached(&self) -> bool {
        self.terminal.attached
    }

    /// Since when no app was, in Unix milliseconds.
    pub fn away_since(&self) -> Option<u64> {
        self.terminal.away_since
    }

    pub(crate) fn connect(&self) -> Result<(UnixStream, Opened)> {
        let mut stream = UnixStream::connect(&self.socket)?;
        let opened = ask(&mut stream, &Ask::Attach { id: self.terminal.id, take: true }, LIST_TIMEOUT)?;
        Ok((stream, opened))
    }

    /// Ends these programs with all they started, and waits until they are gone.
    pub fn end(terminals: &[Self]) {
        let mut sockets: Vec<&Path> = terminals.iter().map(|t| t.socket.as_path()).collect();
        sockets.sort_unstable();
        sockets.dedup();
        for socket in sockets {
            let ids = terminals.iter().filter(|t| t.socket == socket).map(|t| t.terminal.id).collect();
            let ended = UnixStream::connect(socket)
                .map_err(Into::into)
                .and_then(|mut stream| ask::<()>(&mut stream, &Ask::End { ids }, END_TIMEOUT));
            if let Err(err) = ended {
                eprintln!("holder {}: {err:#}", socket.display());
            }
        }
    }
}

/// A session's connection to its holder.
#[derive(Debug)]
pub(crate) struct Link {
    /// How it ended, once it did; see `Session`'s reader.
    pub exit: Arc<Mutex<Option<crate::Exit>>>,
}

impl Link {
    pub fn exit(&self) -> Option<crate::Exit> {
        *self.exit.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn wait_exit(&self, within: Duration) -> Option<crate::Exit> {
        let deadline = Instant::now() + within;
        loop {
            let exit = self.exit();
            if exit.is_some() || Instant::now() >= deadline {
                return exit;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}
