//! The holder's side (see the module above).

use std::collections::BTreeMap;
use std::io;
use std::net::Shutdown;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use duolo_core::proctree::ProcessTree;
use duolo_core::UserError;
use portable_pty::{Child, CommandBuilder, MasterPty};
use serde::Serialize;
use serde_json::Value;

use super::wire::{self, Ask, Ended, Launch, Listed, Opened, Refusal, Resize, Status};
use crate::session::{new_parser, open_pty, process_or_reset, process_tree, Mirror, Size, Terminal};
use crate::session::{GRACE, STOP_TIMEOUT, WRITE_CHUNK};
use crate::status::{Message, Reported, Scanner, QUERY_REPLY};

/// Without a terminal running or anyone connected, a holder ends after this long.
const LINGER: Duration = Duration::from_secs(60);
/// How much of what a program printed is kept as it is; what came before is kept as the screen it made.
const PAST_BYTES: usize = if cfg!(test) { 64 << 10 } else { 4 << 20 };
/// Lines above that screen.
const PAST_LINES: usize = 2_000;
/// An app that asked for a terminal to be started and doesn't say it has it: it gave up, or is gone.
const TAKEN_WITHIN: Duration = Duration::from_secs(10);
/// What was printed last may still be on its way when the program has exited.
const LAST_WORDS: Duration = Duration::from_millis(300);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

fn now() -> u64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
}

/// What a program printed so far, for an app to show the terminal again.
struct Past {
    /// All but `tail`, once that was too much to keep.
    screen: Option<Terminal>,
    tail: Vec<u8>,
    size: Size,
}

impl Past {
    fn push(&mut self, bytes: &[u8]) {
        if self.tail.len() + bytes.len() > PAST_BYTES {
            self.fold();
        }
        self.tail.extend_from_slice(bytes);
    }

    fn fold(&mut self) {
        let size = self.size;
        let screen = self.screen.get_or_insert_with(|| new_parser(size, PAST_LINES));
        process_or_reset(screen, &self.tail, PAST_LINES);
        self.tail = Vec::new();
    }

    fn resize(&mut self, size: Size) {
        if self.screen.is_some() {
            self.fold();
        }
        if let Some(screen) = &mut self.screen {
            let (rows, cols) = size.dims();
            screen.screen_mut().set_size(rows, cols);
        }
        self.size = size;
    }

    /// Printed again in an empty terminal of the same size, this shows what the program's shows.
    fn replay(&mut self) -> Vec<u8> {
        let mut bytes = Vec::new();
        if let Some(screen) = &mut self.screen {
            let title = screen.callbacks().text();
            if !title.is_empty() {
                bytes.extend_from_slice(format!("\x1b]2;{title}\x1b\\").as_bytes());
            }
            bytes.extend(Mirror::latest(screen).bytes);
        }
        bytes.extend_from_slice(&self.tail);
        bytes
    }
}

/// One app's connection to a terminal.
struct Client {
    connection: u64,
    stream: UnixStream,
}

struct State {
    past: Past,
    client: Option<Client>,
    away_since: Option<u64>,
    reported: Option<Reported>,
    working_reports: u64,
    note: Value,
    exit: Option<(u32, bool)>,
    /// An app was told of `exit`.
    exit_told: bool,
}

impl State {
    /// To the app connected, if any. One that no longer reads is let go.
    fn tell(&mut self, kind: u8, body: &[u8]) -> bool {
        let Some(client) = &mut self.client else { return false };
        let sent = wire::send(&mut client.stream, kind, body).is_ok();
        if !sent {
            self.client = None;
            self.away_since = Some(now());
        }
        sent
    }
}

/// What goes to a program, and which connection sent it (none: the holder's own answers).
type Input = (Option<u64>, Vec<u8>);

/// A program and its terminal.
struct Held {
    id: u64,
    label: Value,
    pid: Option<u32>,
    started: Instant,
    tree: ProcessTree,
    master: Mutex<Box<dyn MasterPty + Send>>,
    input: Sender<Input>,
    stopping: AtomicBool,
    state: Mutex<State>,
    exited: Condvar,
    /// The connection in `state`, to end it from outside: `state` is locked while a slow app is written to.
    connected: Mutex<Option<Client>>,
}

impl Held {
    fn start(id: u64, launch: Launch) -> Result<Arc<Self>, Refusal> {
        let failed = |err: anyhow::Error| Refusal {
            not_found: matches!(err.downcast_ref(), Some(UserError::CommandNotFound { .. })),
            message: format!("{err:#}"),
        };
        let size = Size::new(launch.rows, launch.cols);
        let pair = open_pty(size.to_pty()).map_err(failed)?;
        let program = launch.argv.first().cloned().unwrap_or_default();
        let mut cmd = CommandBuilder::from_argv(launch.argv.into_iter().map(Into::into).collect());
        cmd.cwd(&launch.cwd);
        cmd.env_clear();
        for (name, value) in &launch.env {
            cmd.env(name, value);
        }
        let child = pair.slave.spawn_command(cmd).map_err(|_| failed(UserError::CommandNotFound { program }.into()))?;
        drop(pair.slave);
        let reader = pair.master.try_clone_reader().map_err(failed)?;
        let writer = pair.master.take_writer().map_err(failed)?;
        let (input, inputs) = mpsc::channel();
        let held = Arc::new(Self {
            id,
            label: launch.label,
            pid: child.process_id(),
            started: Instant::now(),
            tree: process_tree(child.as_ref()),
            master: Mutex::new(pair.master),
            input,
            stopping: AtomicBool::new(false),
            state: Mutex::new(State {
                past: Past { screen: None, tail: Vec::new(), size },
                client: None,
                away_since: Some(now()),
                reported: None,
                working_reports: 0,
                note: Value::Null,
                exit: None,
                exit_told: false,
            }),
            exited: Condvar::new(),
            connected: Mutex::new(None),
        });
        let (ended, output_ended) = mpsc::channel::<()>();
        let reading = held.clone();
        thread::spawn(move || {
            reading.read(reader);
            drop(ended);
        });
        // Not kept alive by its own writer: that ends with the last sender, which is in it.
        let writing = Arc::downgrade(&held);
        thread::spawn(move || write(writer, &inputs, &writing));
        let waiting = held.clone();
        thread::spawn(move || waiting.wait(child, &output_ended));
        Ok(held)
    }

    /// Reads what the program prints until its terminal closes.
    fn read(&self, mut reader: Box<dyn io::Read + Send>) {
        let mut buf = [0; 16 * 1024];
        let mut status = Scanner::default();
        loop {
            let bytes = match reader.read(&mut buf) {
                Ok(0) => return,
                Ok(n) => &buf[..n],
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return,
            };
            let messages = status.scan(bytes);
            let mut state = lock(&self.state);
            for message in messages {
                match message {
                    // Always answered here: the app may not be there.
                    Message::Query => {
                        let _ = self.input.send((None, QUERY_REPLY.to_vec()));
                    }
                    Message::Report(reported) => {
                        state.working_reports += u64::from(reported == Some(Reported::Working));
                        state.reported = reported;
                    }
                }
            }
            state.past.push(bytes);
            state.tell(wire::OUTPUT, bytes);
        }
    }

    fn wait(&self, mut child: Box<dyn Child + Send + Sync>, output_ended: &mpsc::Receiver<()>) {
        let (code, success) = child.wait().map_or((1, false), |status| (status.exit_code(), status.success()));
        // Something it left running may keep the terminal open.
        let _ = output_ended.recv_timeout(LAST_WORDS);
        let mut state = lock(&self.state);
        state.exit = Some((code, success));
        self.say_exit(&mut state);
        self.exited.notify_all();
    }

    fn say_exit(&self, state: &mut State) {
        let Some((code, success)) = state.exit else { return };
        if let Ok(body) = serde_json::to_vec(&Ended { code, success }) {
            state.exit_told |= state.tell(wire::EXIT, &body);
        }
    }

    fn has_exited(&self, within: Duration) -> bool {
        let running = |state: &mut State| state.exit.is_none();
        let (state, _) =
            self.exited.wait_timeout_while(lock(&self.state), within, running).unwrap_or_else(|p| p.into_inner());
        state.exit.is_some()
    }

    /// Ends the program and all it started, as [`crate::Session::stop`] does.
    fn stop(&self) {
        self.stopping.store(true, Ordering::Relaxed);
        let members = self.tree.members();
        if !self.has_exited(Duration::ZERO) {
            self.tree.hang_up();
            self.has_exited(GRACE);
        }
        self.tree.kill(Some(members), STOP_TIMEOUT);
        self.has_exited(STOP_TIMEOUT);
    }

    fn listed(&self) -> Listed {
        // Not `state`: that may be held while a slow app is written to.
        let attached = lock(&self.connected).is_some();
        let state = lock(&self.state);
        Listed {
            id: self.id,
            label: self.label.clone(),
            running: state.exit.is_none(),
            attached,
            away_since: state.away_since,
        }
    }

    /// Answers the app and shows it the terminal; what the program prints goes to it from here on.
    fn connect(&self, connection: u64, stream: &UnixStream) -> io::Result<()> {
        let mut state = lock(&self.state);
        let size = state.past.size;
        let opened = Opened {
            id: self.id,
            pid: self.pid,
            rows: size.rows,
            cols: size.cols,
            age: u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX),
            reported: state.reported,
            working_reports: state.working_reports,
            note: state.note.clone(),
        };
        let mut to = stream.try_clone()?;
        answer(&mut to, Ok(opened))?;
        wire::send(&mut to, wire::PAST, &state.past.replay())?;
        state.client = Some(Client { connection, stream: to });
        state.away_since = None;
        *lock(&self.connected) = Some(Client { connection, stream: stream.try_clone()? });
        self.say_exit(&mut state);
        Ok(())
    }

    fn disconnect(&self, connection: u64) {
        lock(&self.connected).take_if(|c| c.connection == connection);
        let mut state = lock(&self.state);
        if state.client.take_if(|c| c.connection == connection).is_some() {
            state.away_since = Some(now());
        }
    }

    fn resize(&self, to: Resize) {
        let size = Size::new(to.rows, to.cols);
        let _ = lock(&self.master).resize(size.to_pty());
        lock(&self.state).past.resize(size);
    }
}

/// Writes to a program, telling the app how far that got. Gives up the rest once it is being stopped (see
/// [`crate::session`]'s writer).
fn write(mut writer: Box<dyn io::Write + Send>, inputs: &mpsc::Receiver<Input>, held: &std::sync::Weak<Held>) {
    for (connection, bytes) in inputs {
        for chunk in bytes.chunks(WRITE_CHUNK) {
            let Some(held) = held.upgrade() else { return };
            if held.stopping.load(Ordering::Relaxed) || writer.write_all(chunk).is_err() {
                return;
            }
            let mut state = lock(&held.state);
            if connection.is_some() && state.client.as_ref().map(|c| c.connection) == connection {
                state.tell(wire::WRITTEN, &(chunk.len() as u32).to_be_bytes());
            }
        }
        if writer.flush().is_err() {
            return;
        }
    }
}

struct Server {
    build: String,
    held: Mutex<BTreeMap<u64, Arc<Held>>>,
    next: AtomicU64,
    connections: AtomicUsize,
}

fn answer(to: &mut UnixStream, result: Result<impl Serialize, Refusal>) -> io::Result<()> {
    wire::send(to, wire::ANSWER, &serde_json::to_vec(&result)?)
}

/// Holds terminals for the apps connecting to `socket`, until nobody needs it any more.
pub fn run(socket: &Path, build: &str) -> io::Result<()> {
    serve(socket, build, LINGER)
}

fn serve(socket: &Path, build: &str, linger: Duration) -> io::Result<()> {
    let listener = UnixListener::bind(socket)?;
    std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600))?;
    let server = Arc::new(Server {
        build: build.to_string(),
        held: Mutex::default(),
        next: AtomicU64::new(1),
        connections: AtomicUsize::new(0),
    });
    let accepting = server.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else {
                // Out of file descriptors, perhaps: not a loop that takes a whole processor.
                thread::sleep(Duration::from_millis(200));
                continue;
            };
            let server = accepting.clone();
            server.connections.fetch_add(1, Ordering::SeqCst);
            thread::spawn(move || {
                server.talk(stream);
                server.connections.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    let mut unused_since = Instant::now();
    loop {
        thread::sleep((linger / 4).min(Duration::from_secs(5)));
        let running = lock(&server.held).values().any(|held| !held.has_exited(Duration::ZERO));
        if running || server.connections.load(Ordering::SeqCst) > 0 {
            unused_since = Instant::now();
        } else if unused_since.elapsed() >= linger {
            // An app that comes now finds no socket, and starts another.
            return std::fs::remove_file(socket);
        }
    }
}

impl Server {
    fn talk(&self, mut stream: UnixStream) {
        let ask = match wire::receive(&mut stream) {
            Ok((wire::ASK, body)) => serde_json::from_slice::<Ask>(&body),
            _ => return,
        };
        // Fails only when the app is gone.
        let _ = match ask {
            Ok(Ask::Status) => {
                let held: Vec<_> = lock(&self.held).values().cloned().collect();
                let terminals = held.iter().map(|h| h.listed()).collect();
                answer(&mut stream, Ok(Status { build: self.build.clone(), terminals }))
            }
            Ok(Ask::Use) => answer(&mut stream, Ok(())).map(|()| while wire::receive(&mut stream).is_ok() {}),
            Ok(Ask::Start(launch)) => {
                let id = self.next.fetch_add(1, Ordering::Relaxed);
                match Held::start(id, launch) {
                    Ok(held) => {
                        lock(&self.held).insert(id, held.clone());
                        self.carry(&held, stream, true);
                        Ok(())
                    }
                    Err(refused) => answer(&mut stream, Err::<(), _>(refused)),
                }
            }
            Ok(Ask::Attach { id, take }) => {
                let refuse = |stream: &mut UnixStream, message: &str| {
                    answer(stream, Err::<(), _>(Refusal { not_found: false, message: message.into() }))
                };
                // Not in the `match`, which would keep it locked for as long as the terminal is carried.
                let held = lock(&self.held).get(&id).cloned();
                match held {
                    None => refuse(&mut stream, "no such terminal"),
                    Some(held) => {
                        let before = lock(&held.connected).as_ref().and_then(|c| c.stream.try_clone().ok());
                        match before {
                            Some(_) if !take => refuse(&mut stream, "in use"),
                            before => {
                                // First: whoever writes to it holds the lock until this.
                                before.map(|other| other.shutdown(Shutdown::Both));
                                self.carry(&held, stream, false);
                                Ok(())
                            }
                        }
                    }
                }
            }
            Ok(Ask::End { ids }) => {
                let ending: Vec<_> = {
                    let mut held = lock(&self.held);
                    ids.iter().filter_map(|id| held.remove(id)).collect()
                };
                thread::scope(|scope| {
                    for held in &ending {
                        scope.spawn(|| held.stop());
                    }
                });
                answer(&mut stream, Ok(()))
            }
            Err(err) => answer(&mut stream, Err::<(), _>(Refusal { not_found: false, message: err.to_string() })),
        };
    }

    /// Passes on what the app sends for a terminal until it goes. `new`: it was started for this connection, and goes
    /// with it unless the app says it has it.
    fn carry(&self, held: &Arc<Held>, mut stream: UnixStream, new: bool) {
        static CONNECTIONS: AtomicU64 = AtomicU64::new(1);
        let connection = CONNECTIONS.fetch_add(1, Ordering::Relaxed);
        let mut taken = !new;
        if held.connect(connection, &stream).is_ok() {
            if new {
                let _ = stream.set_read_timeout(Some(TAKEN_WITHIN));
            }
            while let Ok((kind, body)) = wire::receive(&mut stream) {
                match kind {
                    wire::TAKEN => {
                        taken = true;
                        let _ = stream.set_read_timeout(None);
                    }
                    wire::INPUT => {
                        let _ = held.input.send((Some(connection), body));
                    }
                    wire::RESIZE => {
                        if let Ok(size) = serde_json::from_slice(&body) {
                            held.resize(size);
                        }
                    }
                    wire::NOTE => lock(&held.state).note = serde_json::from_slice(&body).unwrap_or_default(),
                    wire::STOP => {
                        held.stop();
                        lock(&self.held).remove(&held.id);
                        break;
                    }
                    _ => {}
                }
            }
        }
        held.disconnect(connection);
        if !taken {
            held.stop();
        }
        // The app that was told how it ended has seen the last of it.
        if !taken || lock(&held.state).exit_told {
            lock(&self.held).remove(&held.id);
        }
    }
}

#[cfg(test)]
pub(super) fn serve_for_test(socket: &Path, build: &str) {
    let (socket, build) = (socket.to_path_buf(), build.to_string());
    let bound = socket.clone();
    thread::spawn(move || serve(&socket, &build, Duration::from_millis(400)));
    while UnixStream::connect(&bound).is_err() {
        thread::sleep(Duration::from_millis(5));
    }
}
