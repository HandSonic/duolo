//! `duolo serve --web`: the UI in a browser, for one user's own server (docs/design/web-client.md).
//!
//! The daemon (`crate::daemon`) listens here too once the user turned it on: plain HTTP on this computer's own address
//! by default, reached through an SSH tunnel, Tailscale or a reverse proxy that adds HTTPS. Whoever signs in has a
//! shell on this computer, so nothing but the page's own files is answered before that. A browser that signed in is
//! served as a [`crate::serve::Viewer`], beside the desktop.

pub mod auth;
mod http;
mod page;
mod socket;

use std::collections::HashMap;
use std::io::{BufReader, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use duolo_core::{Paths, UserError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::rpc::Out;
use crate::serve::Server;
use crate::{Error, Res};
use auth::Auth;
use http::{Reply, Request};
use socket::Timed;

pub const DEFAULT_PORT: u16 = 7420;
/// Connections at a time: a browser opens up to six for the files and one that stays per window.
const CONNECTIONS: usize = 64;
/// How long a connection may take to come up with its next request, all of it.
const IDLE: Duration = Duration::from_secs(15);
/// How long whoever opened a WebSocket has to sign in.
const SIGN_IN: Duration = Duration::from_secs(10);
/// A browser silent for this long is asked whether it is there still (see [`socket::Lines::keep`]).
const SILENCE: Duration = Duration::from_secs(20);
/// How long one write may stall before the browser counts as gone.
const STALLED: Duration = Duration::from_secs(30);
/// How long after the page couldn't be downloaded the next request tries again.
const TRY_AGAIN: Duration = Duration::from_secs(60);

/// Where to listen, all of it: what `duolo serve --web` isn't told is the default, never what an earlier one was told, or
/// it would go on listening where the user believes it doesn't.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Wanted {
    pub bind: IpAddr,
    pub port: u16,
    pub origins: Vec<String>,
}

impl Default for Wanted {
    fn default() -> Self {
        Self { bind: IpAddr::V4(Ipv4Addr::LOCALHOST), port: DEFAULT_PORT, origins: Vec::new() }
    }
}

impl From<auth::Stored> for Wanted {
    fn from(stored: auth::Stored) -> Self {
        let bind = stored.bind.parse().unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
        Self { bind, port: stored.port, origins: stored.origins }
    }
}

impl Wanted {
    fn address(&self) -> SocketAddr {
        SocketAddr::new(self.bind, self.port)
    }
}

/// What `duolo web status` shows.
#[derive(Debug, Serialize, Deserialize)]
pub struct Status {
    /// Where it listens; none while it doesn't.
    pub address: Option<String>,
    pub origins: Vec<String>,
    /// Whether the page's files are here (they are downloaded the first time).
    pub ready: bool,
    pub sessions: Vec<SessionView>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SessionView {
    pub id: String,
    pub name: String,
    pub created: u64,
    pub used: u64,
}

#[derive(Debug)]
struct Listening {
    address: SocketAddr,
    stop: Arc<AtomicBool>,
    accepting: thread::JoinHandle<()>,
}

#[derive(Debug)]
pub struct Web {
    paths: Paths,
    auth: Auth,
    page: Mutex<Page>,
    listening: Mutex<Option<Listening>>,
    connections: Mutex<Connections>,
    /// This process is a `duolo serve --web` itself, not a desktop's daemon that serves browsers for one.
    foreground: AtomicBool,
}

/// Every connection there is, from when it is accepted to its end. Who is let in, and who has to go, is decided here
/// under its one lock, so nobody slips through between the two.
#[derive(Debug, Default)]
struct Connections {
    next: u64,
    all: HashMap<u64, Connection>,
}

#[derive(Debug)]
struct Connection {
    /// To end it, whatever the threads that read and write it wait for.
    stream: TcpStream,
    gone: Arc<AtomicBool>,
    /// The session, once it did.
    signed_in: Option<String>,
}

impl Connections {
    /// Takes one more in. When there are too many, the oldest nobody signed in on makes room: strangers can't keep the
    /// user out by holding on to theirs.
    fn admit(&mut self, stream: TcpStream) -> Option<(u64, Arc<AtomicBool>)> {
        if self.all.len() >= CONNECTIONS {
            let oldest = *self.all.iter().filter(|(_, c)| c.signed_in.is_none()).map(|(id, _)| id).min()?;
            self.end(|id, _| id == oldest);
        }
        self.next += 1;
        let gone = Arc::new(AtomicBool::new(false));
        self.all.insert(self.next, Connection { stream, gone: gone.clone(), signed_in: None });
        Some((self.next, gone))
    }

    /// Ends those `which` picks at once: what they were still to be sent is dropped, what they asked for isn't done.
    fn end(&mut self, which: impl Fn(u64, &Connection) -> bool) {
        self.all.retain(|id, connection| {
            let ends = which(*id, connection);
            if ends {
                connection.gone.store(true, Ordering::SeqCst);
                let _ = connection.stream.shutdown(Shutdown::Both);
            }
            !ends
        });
    }
}

/// A connection while it is served; it leaves [`Connections`] with this.
struct Served {
    web: Arc<Web>,
    id: u64,
    gone: Arc<AtomicBool>,
}

impl Drop for Served {
    fn drop(&mut self) {
        lock(&self.web.connections).all.remove(&self.id);
    }
}

/// The page's files, as far as they were looked for.
#[derive(Debug, Default)]
enum Page {
    #[default]
    Unknown,
    At(PathBuf),
    /// Tried then, and why it didn't work: not tried again right away, however often the browser asks.
    Failed(Instant, String),
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// An origin as browsers write it; `None` when `given` isn't one.
pub fn origin(given: &str) -> Option<String> {
    http::origin(given)
}

/// For `duolo web off` while no daemon runs: the next one serves no browsers.
pub fn forget(paths: &Paths) -> Res<()> {
    let auth = Auth::open(paths.root().join("web.json"));
    if auth.stored().on {
        auth.update(|stored| stored.on = false)?;
    }
    Ok(())
}

impl Web {
    pub fn new(paths: &Paths) -> Arc<Self> {
        Arc::new(Self {
            paths: paths.clone(),
            auth: Auth::open(paths.root().join("web.json")),
            page: Mutex::default(),
            listening: Mutex::default(),
            connections: Mutex::default(),
            foreground: AtomicBool::new(false),
        })
    }

    pub fn listening(&self) -> bool {
        lock(&self.listening).is_some()
    }

    /// Listens again where the daemon before this one did, if browsers were served when that one ended.
    pub fn resume(self: &Arc<Self>, server: &Arc<Server>) {
        let stored = self.auth.stored();
        if !stored.on {
            return;
        }
        if let Err(err) = self.open(server, stored.into()) {
            eprintln!("web: {err}");
        }
    }

    /// Takes the address, for [`Web::start`]: before anything is started that would have to be stopped without it.
    pub fn bind(&self, wanted: &Wanted) -> Res<TcpListener> {
        let address = wanted.address();
        Ok(TcpListener::bind(address).map_err(|err| cannot_listen(address, &err))?)
    }

    /// Serves browsers on `listener` and remembers where for the next daemon. The address.
    pub fn start(self: &Arc<Self>, server: &Arc<Server>, wanted: Wanted, listener: TcpListener) -> Res<SocketAddr> {
        self.foreground.store(true, Ordering::SeqCst);
        Ok(lock(&self.listening).insert(self.listen(server, listener, wanted)?).address)
    }

    /// Starts listening, or moves to where `wanted` says, as [`Web::start`].
    pub fn open(self: &Arc<Self>, server: &Arc<Server>, wanted: Wanted) -> Res<SocketAddr> {
        let address = wanted.address();
        let mut listening = lock(&self.listening);
        let now = match listening.as_ref().filter(|l| l.address == address) {
            Some(same) => {
                self.remember(wanted, same.address)?;
                same.address
            }
            None => {
                // First, as both may be the same port on another of this computer's addresses.
                let before = listening.take().map(|before| {
                    let address = before.address;
                    before.end();
                    address
                });
                match TcpListener::bind(address).and_then(|listener| self.listen(server, listener, wanted)) {
                    Ok(now) => listening.insert(now).address,
                    Err(err) => {
                        // Browsers are still served where they were.
                        let as_stored = self.auth.stored().into();
                        let again =
                            |before| TcpListener::bind(before).and_then(|l| self.listen(server, l, as_stored)).ok();
                        *listening = before.and_then(again);
                        return Err(cannot_listen(address, &err).into());
                    }
                }
            }
        };
        Ok(now)
    }

    fn remember(self: &Arc<Self>, wanted: Wanted, now: SocketAddr) -> std::io::Result<()> {
        self.auth.update(|stored| {
            stored.on = true;
            stored.bind = now.ip().to_string();
            stored.port = now.port();
            stored.origins = wanted.origins;
        })?;
        if !now.ip().is_loopback() {
            eprintln!("web: without HTTPS anyone on the way can read along; see `duolo serve --help`");
        }
        let web = self.clone();
        thread::spawn(move || drop(web.page()));
        Ok(())
    }

    fn listen(
        self: &Arc<Self>,
        server: &Arc<Server>,
        listener: TcpListener,
        wanted: Wanted,
    ) -> std::io::Result<Listening> {
        let address = listener.local_addr()?;
        // Before anyone is let in: whose page may connect is part of it.
        self.remember(wanted, address)?;
        let stop = Arc::new(AtomicBool::new(false));
        let (web, server, stopping) = (self.clone(), server.clone(), stop.clone());
        let accepting = thread::spawn(move || web.accept(&listener, &server, &stopping));
        eprintln!("web: listens on http://{address}");
        Ok(Listening { address, stop, accepting })
    }

    /// Stops listening and lets the browsers go, for good; agents go on.
    pub fn close(&self) -> Res<()> {
        self.auth.update(|stored| stored.on = false)?;
        self.stop();
        Ok(())
    }

    /// The same, but the next daemon serves them again: it finds the address free once this returns.
    pub fn stop(&self) {
        if let Some(listening) = lock(&self.listening).take() {
            listening.end();
        }
        lock(&self.connections).end(|_, _| true);
    }

    /// The folder with the page's files, downloaded when it isn't here. One look at a time.
    fn page(&self) -> Result<PathBuf, String> {
        let mut page = lock(&self.page);
        match &*page {
            Page::At(dir) => return Ok(dir.clone()),
            Page::Failed(at, why) if at.elapsed() < TRY_AGAIN => return Err(why.clone()),
            _ => {}
        }
        let found = page::find(&self.paths).map_or_else(|| page::download(&self.paths), Ok);
        let found = found.map_err(|err| err.localized());
        *page = match &found {
            Ok(dir) => Page::At(dir.clone()),
            Err(why) => {
                eprintln!("web: the page can't be downloaded: {why}");
                Page::Failed(Instant::now(), why.clone())
            }
        };
        found
    }

    /// `web_…`, asked by `duolo web` and `duolo serve --web` over the daemon's own socket, which only this user opens.
    pub fn command(self: &Arc<Self>, server: &Arc<Server>, method: &str, params: Value) -> Result<Value, Error> {
        let json = |value: serde_json::Result<Value>| value.map_err(|err| Error::from(anyhow::Error::from(err)));
        match method {
            "web_open" => {
                let wanted: Wanted = serde_json::from_value(params).map_err(anyhow::Error::from)?;
                Ok(json!(self.open(server, wanted)?.to_string()))
            }
            "web_link" => {
                let Some(address) = lock(&self.listening).as_ref().map(|l| l.address) else { return Ok(Value::Null) };
                let stored = self.auth.stored();
                let base = stored.origins.first().cloned().unwrap_or_else(|| format!("http://{}", shown(address)));
                // After a `#`: browsers keep that part to themselves, so no proxy's log has it.
                Ok(json!(format!("{base}/#code={}", self.auth.code())))
            }
            "web_status" => {
                let stored = self.auth.stored();
                let view = |s: auth::Session| SessionView { id: s.id, name: s.name, created: s.created, used: s.used };
                json(serde_json::to_value(Status {
                    address: lock(&self.listening).as_ref().map(|l| l.address.to_string()),
                    origins: stored.origins,
                    ready: page::find(&self.paths).is_some(),
                    sessions: stored.sessions.into_iter().map(view).collect(),
                }))
            }
            "web_revoke" => {
                let id = params["id"].as_str().unwrap_or_default();
                let known = self.auth.revoke(id)?;
                let theirs = |c: &Connection| c.signed_in.as_deref() == Some(id);
                lock(&self.connections).end(|_, connection| theirs(connection));
                Ok(json!(known))
            }
            // The `duolo serve --web` that waited to take over was stopped.
            "web_unwanted" if self.foreground.load(Ordering::SeqCst) => Ok(Value::Null),
            "web_off" | "web_unwanted" => {
                self.close()?;
                Ok(Value::Null)
            }
            _ => Err(Error::internal(format!("unknown method {method}"))),
        }
    }

    fn accept(self: &Arc<Self>, listener: &TcpListener, server: &Arc<Server>, stop: &AtomicBool) {
        for stream in listener.incoming() {
            let Ok((stream, handle)) = stream.and_then(|s| Ok((s.try_clone()?, s))) else {
                if stop.load(Ordering::SeqCst) {
                    return;
                }
                // Out of file descriptors, perhaps: not a loop that takes a whole processor.
                thread::sleep(Duration::from_millis(200));
                continue;
            };
            let admitted = {
                let mut connections = lock(&self.connections);
                // Asked under the lock: `close` ends every connection there is after it said to stop.
                if stop.load(Ordering::SeqCst) {
                    return;
                }
                connections.admit(handle)
            };
            let Some((id, gone)) = admitted else { continue };
            let (served, server) = (Served { web: self.clone(), id, gone }, server.clone());
            // Without a thread for it, it ends with `served`.
            let _ = thread::Builder::new().name("web".into()).spawn(move || served.web.serve(stream, &server, &served));
        }
    }

    fn serve(&self, stream: TcpStream, server: &Arc<Server>, served: &Served) {
        if stream.set_nodelay(true).and_then(|()| stream.set_write_timeout(Some(STALLED))).is_err() {
            return;
        }
        let mut reader = BufReader::new(Timed::new(stream));
        loop {
            reader.get_mut().within(IDLE);
            let Some(request) = Request::read(&mut reader) else { return };
            let origins = self.auth.stored().origins;
            if request.path == "/ws" && request.wants_websocket() {
                if request.get && request.host_known(&origins) && request.same_origin(&origins) {
                    self.upgrade(&request, reader, server, served);
                } else {
                    let _ = Reply::status("403 Forbidden").write(&request, &mut reader.get_mut().stream);
                }
                return;
            }
            let reply = match () {
                () if !request.host_known(&origins) => Reply::status("421 Misdirected Request"),
                () if !request.get && !request.head => Reply::status("405 Method Not Allowed"),
                () => self.reply(&request),
            };
            if !reply.write(&request, &mut reader.get_mut().stream).unwrap_or(false) {
                return;
            }
        }
    }

    fn reply(&self, request: &Request) -> Reply {
        if let Some(rest) = request.path.strip_prefix("/files/") {
            return self.picture(rest).unwrap_or_else(|| Reply::status("404 Not Found"));
        }
        match self.page() {
            Ok(dir) => http::page_file(&dir, &request.path, request.header("host").unwrap_or_default()),
            Err(err) => {
                let body = duolo_core::tf("cli.webNoPage", &[("detail", &err)]) + "\n";
                let mime = "text/plain; charset=utf-8";
                Reply { mime, body: body.into_bytes(), ..Reply::status("503 Service Unavailable") }
            }
        }
    }

    /// `<ticket>/image/<id>.<ext>`, a picture of a message, or `<ticket>/preview/<folder>/<file>`, one in a task.
    fn picture(&self, path: &str) -> Option<Reply> {
        let (ticket, rest) = path.split_once('/')?;
        if !self.auth.shows(ticket) {
            return None;
        }
        let (file, mime, keep) = if let Some(name) = rest.strip_prefix("image/") {
            let (id, extension) = name.rsplit_once('.')?;
            let mime = duolo_core::Image::TYPES.iter().find(|(_, e)| *e == extension)?.0;
            // An image never changes: its id is new for each.
            (duolo_core::Image::valid_id(id).then(|| self.paths.attachments().join(name))?, mime, true)
        } else {
            let (folder, file) = duolo_plugin_host::files::split_request(rest.strip_prefix("preview/")?)?;
            let (file, mime) = crate::viewer::picture(&folder, &file)?;
            (file, mime, false)
        };
        let body = std::fs::read(file).ok()?;
        // Opened on its own, an SVG is a page: without scripts, and not one of this address.
        let policy = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:".to_string();
        Some(Reply { status: "200 OK", mime, keep, policy, body })
    }

    fn upgrade(&self, request: &Request, mut reader: BufReader<Timed>, server: &Arc<Server>, served: &Served) {
        let Some(key) = request.header("sec-websocket-key") else { return };
        let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
        let answer = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        );
        if reader.get_mut().stream.write_all(answer.as_bytes()).is_err() {
            return;
        }
        reader.get_mut().within(SIGN_IN);
        let Ok((mut lines, mut frames)) = socket::halves(reader) else { return };
        let Some(first) = lines.first() else { return };
        frames.deflate = serde_json::from_str(&first).is_ok_and(|first: Value| first["deflate"] == true);
        let signed_in =
            self.sign_in(&first).and_then(|(session, token)| Some((self.let_in(served.id, session)?, token)));
        let Some((ticket, token)) = signed_in else {
            let _ = frames.write_all(br#"{"refused":true}"#).and_then(|()| frames.flush());
            return;
        };
        let hello = json!({
            "token": token,
            "ticket": ticket,
            "build": crate::rpc::build(),
            "instance": crate::rpc::instance(),
        });
        let sent = serde_json::to_vec(&hello).map_err(std::io::Error::other);
        let sent = sent.and_then(|hello| frames.write_all(&hello)).and_then(|()| frames.flush());
        if sent.and_then(|()| lines.keep(SILENCE)).is_err() {
            return;
        }
        let out = Arc::new(Out::new(frames));
        let pong = out.clone();
        lines.on_ping(move || drop(pong.notify("pong", Value::Null)));
        server.serve_viewer(BufReader::new(lines), &out, served.gone.clone());
    }

    /// Notes that `session` signed in on connection `id`: its ticket for pictures. `None` when the connection was ended or the
    /// session revoked meanwhile; from here on either ends this connection too.
    fn let_in(&self, id: u64, session: String) -> Option<String> {
        let mut connections = lock(&self.connections);
        let connection = connections.all.get_mut(&id)?;
        let ticket = self.auth.ticket(&session)?;
        connection.signed_in = Some(session);
        Some(ticket)
    }

    /// The first message: a code from `duolo web link`, traded for a token which goes back, or that token. With both it
    /// stays the browser it is, and the link is used up.
    fn sign_in(&self, first: &str) -> Option<(String, Option<String>)> {
        #[derive(Deserialize)]
        struct First {
            #[serde(default)]
            code: Option<String>,
            #[serde(default)]
            token: Option<String>,
            #[serde(default)]
            name: String,
        }
        let first: First = serde_json::from_str(first).ok()?;
        if let Some(session) = first.token.as_deref().and_then(|token| self.auth.session(token)) {
            if let Some(code) = &first.code {
                self.auth.spend(code);
            }
            return Some((session, None));
        }
        let traded = self.auth.trade(&first.code?, &first.name);
        let (session, token) = traded.map_err(|err| eprintln!("web: signing in: {err}")).ok()??;
        Some((session, Some(token)))
    }
}

fn cannot_listen(address: SocketAddr, err: &std::io::Error) -> UserError {
    UserError::CannotListen { address: address.to_string(), detail: err.to_string() }
}

/// An address to open on the computer itself: one that means "every interface" isn't one to go to.
fn shown(address: SocketAddr) -> SocketAddr {
    if address.ip().is_unspecified() {
        return SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), address.port());
    }
    address
}

impl Listening {
    fn end(self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wakes the thread that waits for the next connection.
        if TcpStream::connect_timeout(&shown(self.address), Duration::from_secs(1)).is_ok() {
            let _ = self.accepting.join();
        }
    }
}
