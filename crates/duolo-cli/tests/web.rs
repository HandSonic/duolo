//! `duolo serve --web` as a browser meets it (docs/design/web-client.md): the real program, over HTTP and WebSockets,
//! also beside a desktop.
//!
//!     cargo test -p duolo-cli --features web --test web

#![cfg(all(unix, feature = "web"))]

mod support;

use std::io::{BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use base64::Engine as _;
use duolo_host::client::Remote;
use serde_json::{json, Value};
use tungstenite::client::IntoClientRequest;
use tungstenite::{Message, WebSocket};

const WAIT: Duration = Duration::from_secs(20);

/// A server someone uses from a browser; its processes end with the test.
struct Server {
    dir: tempfile::TempDir,
    port: u16,
    serving: Vec<Child>,
}

impl Drop for Server {
    fn drop(&mut self) {
        for child in &mut self.serving {
            let _ = child.kill();
            let _ = child.wait();
        }
        let info = std::fs::read(self.home().join("run/serve.json")).unwrap_or_default();
        if let Some(pid) = serde_json::from_slice::<Value>(&info).ok().and_then(|info| info["pid"].as_u64()) {
            let _ = Command::new("kill").args(["-9", &pid.to_string()]).stderr(Stdio::null()).status();
        }
    }
}

impl Server {
    /// With one task whose agent runs `script` with `sh`.
    fn new(script: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let server = Self { dir, port, serving: Vec::new() };
        let (home, shop) = (server.home(), server.dir.path().join("shop"));
        std::fs::create_dir_all(shop.join("wt1")).unwrap();
        support::isolate_agents(&home);
        duolo_engine::Engine::open(duolo_core::Paths::at(&home)).unwrap().add_project(&shop).unwrap();
        let config = format!("[agents.plain]\ncommand = \"sh\"\nargs = [\"-c\", {script:?}, \"agent\"]\n");
        let mut file = std::fs::OpenOptions::new().append(true).open(home.join("config.toml")).unwrap();
        write!(file, "\n{config}").unwrap();
        std::fs::write(home.join("settings.json"), r#"{"permission": "own"}"#).unwrap();
        let state = home.join("state.json");
        let mut value: Value = serde_json::from_slice(&std::fs::read(&state).unwrap()).unwrap();
        value["tasks"] = json!([{
            "id": 1, "project": "shop", "title": "T", "prompt": "", "branch": "duolo/1-t", "base": "main",
            "worktree": shop.join("wt1").display().to_string(), "created_at": 1, "reviewer": "shell",
            "agents": [{ "id": 1, "kind": "plain", "role": "writer" }]
        }]);
        value["next_task_id"] = 2.into();
        std::fs::write(&state, serde_json::to_vec(&value).unwrap()).unwrap();

        let page = server.dir.path().join("page");
        std::fs::create_dir_all(page.join("assets")).unwrap();
        std::fs::write(page.join("index.html"), "<html>the page</html>").unwrap();
        std::fs::write(page.join("assets/main-1.js"), "js".repeat(4000)).unwrap();
        std::fs::write(page.join("build.txt"), duolo_core::build()).unwrap();
        server
    }

    fn home(&self) -> PathBuf {
        self.dir.path().join("home")
    }

    fn duolo(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_duolo"));
        cmd.args(args).env("DUOLO_HOME", self.home()).env("HOME", self.home()).env("SHELL", "/bin/sh");
        cmd.env("DUOLO_WEB_ROOT", self.dir.path().join("page"))
            .env_remove("DUOLO_TEST_BUILD")
            .env("LANG", "en_US.UTF-8");
        cmd
    }

    fn start(&mut self) {
        self.start_with(&["--origin", "https://duolo.example.com"]);
    }

    fn start_with(&mut self, more: &[&str]) {
        let port = self.port.to_string();
        let mut cmd = self.duolo(&[&["serve", "--web", "--port", &port], more].concat());
        self.serving.push(cmd.stdin(Stdio::null()).stdout(Stdio::null()).spawn().unwrap());
        self.wait_until_listening();
    }

    /// Ends the `serve --web` started last with `signal`.
    fn stop(&mut self, signal: &str) {
        let mut last = self.serving.pop().unwrap();
        assert!(Command::new("kill").args([signal, &last.id().to_string()]).status().unwrap().success());
        let deadline = Instant::now() + WAIT;
        while last.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "{signal} didn't end it");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn listens(&self) -> bool {
        TcpStream::connect(("127.0.0.1", self.port)).is_ok()
    }

    fn wait_until_listening(&self) {
        let deadline = Instant::now() + WAIT;
        while TcpStream::connect(("127.0.0.1", self.port)).is_err() {
            assert!(Instant::now() < deadline, "nothing listens");
            std::thread::sleep(Duration::from_millis(50));
        }
        // The port is taken before anything else is started; answers come once the rest is there too.
        assert!(self.get("/", &self.here()).contains("the page"));
    }

    fn says(&self, args: &[&str]) -> String {
        let output = self.duolo(args).output().unwrap();
        String::from_utf8(output.stdout).unwrap()
    }

    fn code(&self) -> String {
        let link = self.says(&["web", "link"]);
        link.trim().split_once("#code=").unwrap_or_else(|| panic!("no code in {link:?}")).1.to_string()
    }

    /// A request as a browser sends it; the whole answer.
    fn get(&self, path: &str, headers: &str) -> String {
        let mut socket = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        write!(socket, "GET {path} HTTP/1.1\r\n{headers}Connection: close\r\n\r\n").unwrap();
        let mut answer = Vec::new();
        socket.read_to_end(&mut answer).unwrap();
        String::from_utf8_lossy(&answer).into_owned()
    }

    fn here(&self) -> String {
        format!("Host: 127.0.0.1:{}\r\n", self.port)
    }

    fn open(&self, origin: &str) -> Result<WebSocket<TcpStream>, String> {
        let mut request = format!("ws://127.0.0.1:{}/ws", self.port).into_client_request().unwrap();
        if !origin.is_empty() {
            request.headers_mut().insert("Origin", origin.parse().unwrap());
        }
        let socket = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        socket.set_read_timeout(Some(Duration::from_millis(100))).unwrap();
        let mut handshake = tungstenite::client(request, socket);
        loop {
            match handshake {
                Ok((socket, _)) => return Ok(socket),
                Err(tungstenite::HandshakeError::Interrupted(waiting)) => handshake = waiting.handshake(),
                Err(err) => return Err(err.to_string()),
            }
        }
    }

    fn browser(&self, first: Value) -> Browser {
        let socket = self.open(&format!("http://127.0.0.1:{}", self.port)).unwrap();
        let mut browser = Browser { socket, hello: Value::Null, notes: Vec::new(), next: 1 };
        browser.socket.send(Message::text(first.to_string())).unwrap();
        browser.hello = browser.read(Instant::now() + WAIT).expect("no answer to signing in");
        browser
    }

    fn signed_in(&self) -> Browser {
        self.browser(json!({ "code": self.code(), "name": "Test browser" }))
    }

    /// A desktop, as over SSH.
    fn desktop(&self) -> Desktop {
        let mut attach =
            self.duolo(&["serve", "--attach"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let mut output = BufReader::new(attach.stdout.take().unwrap());
        let mut line = String::new();
        while !line.starts_with("DUOLO-READY") {
            line.clear();
            assert_ne!(std::io::BufRead::read_line(&mut output, &mut line).unwrap(), 0, "ended without a word");
        }
        let (tx, notes) = mpsc::channel();
        let note = move |method: &str, params| drop(tx.send((method.to_string(), params)));
        let remote = Remote::start(output, attach.stdin.take().unwrap(), note, || {});
        remote.call("hello", json!({ "build": duolo_core::build() })).unwrap();
        Desktop { attach, remote, notes }
    }
}

struct Desktop {
    attach: Child,
    remote: Arc<Remote>,
    notes: mpsc::Receiver<(String, Value)>,
}

impl Drop for Desktop {
    fn drop(&mut self) {
        let _ = self.attach.kill();
        let _ = self.attach.wait();
    }
}

impl Desktop {
    /// What its snapshots say of the agent until `matches`.
    fn agent(&self, matches: impl Fn(&Value) -> bool) {
        let deadline = Instant::now() + WAIT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let (method, params) = self.notes.recv_timeout(left).expect("no such snapshot");
            assert_ne!(method, "replaced", "a browser took the desktop's place");
            if method == "snapshot" && matches(&params["projects"][0]["tasks"][0]["agents"][0]) {
                return;
            }
        }
    }
}

struct Browser {
    socket: WebSocket<TcpStream>,
    hello: Value,
    notes: Vec<Value>,
    next: u64,
}

impl Browser {
    /// The next message; `None` once the connection is closed.
    fn read(&mut self, deadline: Instant) -> Option<Value> {
        loop {
            match self.socket.read() {
                Ok(Message::Text(text)) => return Some(serde_json::from_str(text.as_str()).unwrap()),
                Ok(Message::Binary(bytes)) => {
                    let mut text = String::new();
                    flate2::read::ZlibDecoder::new(bytes.as_ref()).read_to_string(&mut text).unwrap();
                    return Some(serde_json::from_str(&text).unwrap());
                }
                Ok(Message::Close(_)) => return None,
                Ok(_) => {}
                Err(tungstenite::Error::Io(err))
                    if matches!(err.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) =>
                {
                    assert!(Instant::now() < deadline, "nothing came");
                }
                Err(_) => return None,
            }
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next;
        self.next += 1;
        let request = json!({ "id": id, "method": method, "params": params });
        self.socket.send(Message::text(request.to_string())).unwrap();
        loop {
            let message = self.read(Instant::now() + WAIT).expect("the connection ended");
            if message["id"] != id {
                self.notes.push(message);
                continue;
            }
            return match message.get("error") {
                Some(error) => Err(error["message"].as_str().unwrap().to_string()),
                None => Ok(message["result"].clone()),
            };
        }
    }

    fn wait_for(&mut self, method: &str, matches: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(at) = self.notes.iter().position(|n| n["method"] == method && matches(&n["params"])) {
                return self.notes.remove(at)["params"].take();
            }
            let message = self.read(deadline).unwrap_or_else(|| panic!("ended before {method}"));
            self.notes.push(message);
        }
    }

    /// Waits until the terminal printed `text`; all it printed meanwhile.
    fn prints(&mut self, text: &str) -> String {
        let mut all = String::new();
        while !all.contains(text) {
            let params = self.wait_for("terminal", |_| true);
            all += &printed(&json!({ "method": "terminal", "params": params })).unwrap();
        }
        all
    }

    fn size(&mut self, rows: u16, cols: u16) {
        self.wait_for("terminal-size", |p| p["rows"] == rows && p["cols"] == cols);
    }
}

/// The output in a message, if it is a terminal's.
fn printed(note: &Value) -> Option<String> {
    let data = (note["method"] == "terminal").then(|| note["params"]["data"].as_str())??;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data).unwrap();
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// Prints more than any connection holds when told to `flood`, and what is typed.
const FLOOD: &str = "while read -r line; do if [ \"$line\" = flood ]; then yes 0123456789012345678901234567890123456789 | head -c 30000000; fi; echo got $line; done";

/// Prints its size whenever it changes, and what is typed.
const ECHO: &str =
    "trap 'echo size $(stty size)' WINCH; echo ready; while true; do read -r line && echo got $line; done";

fn terminal() -> Value {
    json!({ "task": 1, "agent": 1 })
}

fn with(mut params: Value, more: Value) -> Value {
    params.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    params
}

/// Without `--web` nothing listens.
#[test]
fn a_daemon_a_desktop_started_serves_no_browser() {
    let server = Server::new(ECHO);
    let desktop = server.desktop();
    assert!(desktop.remote.call("status", Value::Null).is_ok());
    assert!(TcpStream::connect(("127.0.0.1", server.port)).is_err());
    assert!(!server.home().join("web.json").exists());
    assert!(!server.duolo(&["web", "link"]).output().unwrap().status.success());
}

/// Strangers get the page and nothing else.
#[test]
fn nothing_is_answered_before_signing_in() {
    let mut server = Server::new(ECHO);
    server.start();
    let here = server.here();
    let page = server.get("/", &here);
    assert!(page.starts_with("HTTP/1.1 200") && page.contains("the page"), "{page}");
    assert!(page.contains("frame-ancestors 'none'"), "{page}");
    assert!(server.get("/assets/main-1.js", &here).contains("immutable"));
    let zipped = server.get("/assets/main-1.js", &format!("{here}Accept-Encoding: gzip\r\n"));
    assert!(zipped.contains("Content-Encoding: gzip") && zipped.len() < 2000);
    for path in ["/build.txt", "/files/x/image/a.png", "/ws", "/../home/web.json", "/assets/%2e%2e/build.txt"] {
        assert!(server.get(path, &here).starts_with("HTTP/1.1 404"), "{path}");
    }
    // A page of someone else's whose name leads here, and one of another program's on this computer.
    assert!(server.get("/", "Host: evil.example\r\n").starts_with("HTTP/1.1 421"));
    assert!(server.open("https://evil.example").is_err());
    assert!(server.open("http://127.0.0.1:3000").is_err());
    assert!(server.open("").is_err());
    assert!(server.open("https://duolo.example.com").is_ok());

    for first in
        [json!({}), json!({ "code": "wrong" }), json!({ "token": "wrong" }), json!({ "id": 1, "method": "snapshot" })]
    {
        let mut refused = server.browser(first);
        assert_eq!(refused.hello, json!({ "refused": true }));
        assert!(refused.read(Instant::now() + WAIT).is_none());
    }
}

/// A link signs in once; the token it gives works until revoked, which also ends the connection.
#[test]
fn a_browser_signs_in_and_out() {
    let mut server = Server::new(ECHO);
    server.start();
    let code = server.code();
    let mut first = server.browser(json!({ "code": code, "name": "Test browser" }));
    let token = first.hello["token"].as_str().unwrap().to_string();
    assert_eq!(server.browser(json!({ "code": code })).hello, json!({ "refused": true }));
    let mut second = server.browser(json!({ "token": token }));
    assert_eq!(second.hello["token"], Value::Null);
    assert_eq!(second.call("hello", Value::Null).unwrap()["build"], duolo_core::build());
    // Not for browsers.
    for method in
        ["shutdown", "prepare_restart", "status", "tunnel_open", "phone_overview", "set_locale", "web_link", "web_off"]
    {
        assert!(second.call(method, json!({ "locale": "de" })).is_err(), "{method}");
    }
    assert!(second.call("snapshot", Value::Null).unwrap()["projects"].is_array());

    let status = server.says(&["web", "status"]);
    assert!(status.contains("Test browser") && !status.contains(&token), "{status}");
    let id = status.lines().find(|l| l.contains("Test browser")).unwrap().split(' ').next().unwrap();
    server.says(&["web", "revoke", id]);
    while first.read(Instant::now() + WAIT).is_some() {}
    while second.read(Instant::now() + WAIT).is_some() {}
    assert_eq!(server.browser(json!({ "token": token })).hello, json!({ "refused": true }));
}

/// Turned off, it answers nobody, whoever had a connection open already.
#[test]
fn turned_off_it_ends_every_connection() {
    let mut server = Server::new(ECHO);
    server.start();
    let mut browser = server.signed_in();
    let token = browser.hello["token"].as_str().unwrap().to_string();
    let request = format!("GET / HTTP/1.1\r\n{}\r\n", server.here());
    // As a proxy keeps one.
    let mut kept = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
    kept.set_read_timeout(Some(WAIT)).unwrap();
    kept.write_all(request.as_bytes()).unwrap();
    let mut answer = String::new();
    while !answer.contains("the page") {
        let mut part = [0; 4096];
        let read = kept.read(&mut part).unwrap();
        assert_ne!(read, 0, "{answer}");
        answer += &String::from_utf8_lossy(&part[..read]);
    }
    let mut signing_in = server.open(&format!("http://127.0.0.1:{}", server.port)).unwrap();

    server.says(&["web", "off"]);
    while browser.read(Instant::now() + WAIT).is_some() {}
    let _ = kept.write_all(request.as_bytes());
    let mut rest = Vec::new();
    let _ = kept.read_to_end(&mut rest);
    assert!(rest.is_empty(), "{}", String::from_utf8_lossy(&rest));
    signing_in.send(Message::text(json!({ "token": token }).to_string())).unwrap();
    let mut late = Browser { socket: signing_in, hello: Value::Null, notes: Vec::new(), next: 1 };
    assert!(late.read(Instant::now() + WAIT).is_none());
    assert!(TcpStream::connect(("127.0.0.1", server.port)).is_err());
}

/// Asked to listen where something else does, it stays where it was.
#[test]
fn a_port_in_use_leaves_browsers_where_they_were() {
    let mut server = Server::new(ECHO);
    server.start();
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = taken.local_addr().unwrap().port().to_string();
    let moved = server.duolo(&["serve", "--web", "--port", &port]).stdin(Stdio::null()).output().unwrap();
    assert!(!moved.status.success());
    assert!(server.get("/", &server.here()).contains("the page"));
    assert!(server.says(&["web", "status"]).contains(&server.port.to_string()));
}

/// Whoever can reach the port but not sign in keeps nobody out: not by holding connections, nor by guessing.
#[test]
fn strangers_keep_nobody_out() {
    let mut server = Server::new(ECHO);
    server.start();
    let mut signed_in = server.signed_in();
    let origin = format!("http://127.0.0.1:{}", server.port);
    let held: Vec<_> = (0..80).filter_map(|_| server.open(&origin).ok()).collect();
    for _ in 0..12 {
        assert_eq!(server.browser(json!({ "code": "wrong" })).hello, json!({ "refused": true }));
    }
    assert!(server.get("/", &server.here()).contains("the page"));
    assert!(server.signed_in().hello["token"].is_string());
    assert!(signed_in.call("snapshot", Value::Null).is_ok(), "one signed in made room for them");
    drop(held);
}

/// Revoked, a browser does nothing more, also one that is slow to take what was sent to it.
#[test]
fn a_revoked_browser_does_nothing_more() {
    // Not so much that the connection counts as stalled before it is revoked.
    let mut server = Server::new(&FLOOD.replace("30000000", "3000000"));
    server.start();
    let mut slow = server.signed_in();
    slow.call("start_agent", terminal()).unwrap();
    slow.call("attach", terminal()).unwrap();
    let id = server.says(&["web", "status"]);
    let id = id.lines().find(|l| l.contains("Test browser")).unwrap().split(' ').next().unwrap().to_string();
    let mut other = server.signed_in();
    other.call("attach", terminal()).unwrap();
    other.call("write", with(terminal(), json!({ "data": "flood\r" }))).unwrap();
    other.prints("got flood");
    server.says(&["web", "revoke", &id]);
    let typed = with(terminal(), json!({ "data": "revoked\r" }));
    let _ = slow.socket.send(Message::text(json!({ "id": 99, "method": "write", "params": typed }).to_string()));
    std::thread::sleep(Duration::from_millis(300));
    other.call("write", with(terminal(), json!({ "data": "after\r" }))).unwrap();
    let shown = other.prints("got after");
    assert!(!shown.contains("revoked"), "{shown}");
}

/// The port is taken: said so before any agent that was to go on is started, as a service manager tries again and again.
#[test]
fn a_port_in_use_starts_no_agent() {
    let mut server = Server::new("echo run >> \"$DUOLO_HOME/runs\"; echo ready; while true; do read -r line; done");
    server.start();
    let mut browser = server.signed_in();
    browser.call("start_agent", terminal()).unwrap();
    browser.call("attach", terminal()).unwrap();
    browser.prints("ready");
    server.stop("-TERM");
    let runs = || std::fs::read_to_string(server.home().join("runs")).unwrap().lines().count();
    assert_eq!(runs(), 1);
    let taken = std::net::TcpListener::bind(("127.0.0.1", server.port)).unwrap();
    for _ in 0..3 {
        let port = server.port.to_string();
        let tried = server.duolo(&["serve", "--web", "--port", &port]).stdin(Stdio::null()).output().unwrap();
        assert!(!tried.status.success());
        // Nor does it get as far as being a daemon desktops connect to, which is when agents go on.
        let said = String::from_utf8_lossy(&tried.stderr).into_owned();
        assert!(!said.contains("serve.sock"), "{said}");
    }
    assert_eq!(runs(), 1);
    drop(taken);
    server.start();
    let mut browser = server.signed_in();
    browser.wait_for("snapshot", |s| s["projects"][0]["tasks"][0]["agents"][0]["status"] == "running");
}

/// A browser hears of a terminal's new size before what the program drew for it.
#[test]
fn a_new_size_comes_before_what_is_drawn_for_it() {
    let mut server = Server::new(ECHO);
    server.start();
    let desktop = server.desktop();
    desktop.remote.call("start_agent", terminal()).unwrap();
    desktop.remote.call("attach", terminal()).unwrap();
    let mut browser = server.signed_in();
    browser.call("attach", terminal()).unwrap();
    browser.prints("ready");
    for cols in [90, 100, 110, 120] {
        desktop.remote.call("resize", with(terminal(), json!({ "rows": 40, "cols": cols }))).unwrap();
        let mut told = false;
        loop {
            let note = browser.read(Instant::now() + WAIT).unwrap();
            told |= note["method"] == "terminal-size" && note["params"]["cols"] == cols;
            if printed(&note).is_some_and(|text| text.contains(&format!("size 40 {cols}"))) {
                break;
            }
        }
        assert!(told, "drawn for {cols} columns before the browser had them");
    }
}

/// Attached twice, as after a lost connection, a terminal shows its history once.
#[test]
fn attaching_again_starts_the_terminal_over() {
    let mut server = Server::new(ECHO);
    server.start();
    let mut browser = server.signed_in();
    browser.call("start_agent", terminal()).unwrap();
    for _ in 0..2 {
        browser.call("attach", terminal()).unwrap();
        browser.prints("ready");
    }
    browser.notes.clear();
    browser.call("attach", terminal()).unwrap();
    let first = browser.wait_for("terminal", |_| true);
    let first = printed(&json!({ "method": "terminal", "params": first })).unwrap();
    assert!(first.starts_with("\u{1b}c") && first.contains("ready"), "{first:?}");
}

/// The pictures of a signed-in browser: also those the page shows only after its connection was lost, but none once it
/// is signed out.
#[test]
fn pictures_need_a_signed_in_browsers_ticket() {
    let mut server = Server::new(ECHO);
    server.start();
    let mut browser = server.signed_in();
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let image = browser.call("save_image", json!({ "data": png })).unwrap();
    let path = |ticket: &str| format!("/files/{ticket}/image/{}.png", image["id"].as_str().unwrap());
    let ticket = browser.hello["ticket"].as_str().unwrap().to_string();
    let answer = server.get(&path(&ticket), &server.here());
    assert!(answer.starts_with("HTTP/1.1 200") && answer.contains("sandbox"), "{answer}");
    assert!(server.get(&path("guess"), &server.here()).starts_with("HTTP/1.1 404"));
    let secret = format!("/files/{ticket}/image/../../web.json");
    assert!(server.get(&secret, &server.here()).starts_with("HTTP/1.1 404"));
    let token = browser.hello["token"].clone();
    drop(browser);
    let again = server.browser(json!({ "token": token }));
    assert_eq!(again.hello["ticket"], ticket);
    drop(again);
    std::thread::sleep(Duration::from_millis(300));
    assert!(server.get(&path(&ticket), &server.here()).starts_with("HTTP/1.1 200"));
    let status = server.says(&["web", "status"]);
    let id = status.lines().find(|l| l.contains("Test browser")).unwrap().split(' ').next().unwrap();
    server.says(&["web", "revoke", id]);
    assert!(server.get(&path(&ticket), &server.here()).starts_with("HTTP/1.1 404"));
}

/// Stopped, it stays stopped: a daemon a desktop starts later doesn't open the port again.
#[test]
fn stopped_it_serves_no_browser_later() {
    for signal in ["-INT", "-TERM"] {
        let mut server = Server::new(ECHO);
        server.start();
        server.stop(signal);
        assert!(server.duolo(&["web", "off"]).output().unwrap().status.success(), "nothing runs: it is off");
        server.start();
        server.stop(signal);
        let desktop = server.desktop();
        assert!(desktop.remote.call("status", Value::Null).is_ok());
        assert!(!server.listens(), "{signal}");
    }
}

/// Also when it only waited to take over from the desktop's daemon, which served browsers for it.
#[test]
fn stopped_while_waiting_it_serves_no_browser() {
    let mut server = Server::new(ECHO);
    let desktop = server.desktop();
    server.start();
    server.stop("-INT");
    assert!(!server.listens());
    assert!(desktop.remote.call("status", Value::Null).is_ok());
}

/// But one the user started, or the service manager, goes on when another that waited beside it is stopped.
#[test]
fn stopping_a_second_one_leaves_the_first() {
    let mut server = Server::new(ECHO);
    server.start();
    server.start();
    // Until it waits.
    std::thread::sleep(Duration::from_secs(1));
    server.stop("-INT");
    std::thread::sleep(Duration::from_millis(300));
    assert!(server.listens());
}

/// Killed without a chance to say so, it is still turned off by `web off`.
#[test]
fn off_works_without_a_daemon() {
    let mut server = Server::new(ECHO);
    server.start();
    server.stop("-KILL");
    assert!(server.duolo(&["web", "off"]).output().unwrap().status.success());
    let desktop = server.desktop();
    assert!(desktop.remote.call("status", Value::Null).is_ok());
    assert!(!server.listens());
}

/// What `serve --web` isn't told is what its help says, not what an earlier one was told.
#[test]
fn options_left_out_are_the_defaults() {
    let mut server = Server::new(ECHO);
    server.start();
    assert!(server.says(&["web", "link"]).starts_with("https://duolo.example.com/"));
    server.stop("-TERM");
    let file = server.home().join("web.json");
    let mut stored: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    stored["bind"] = "::1".into();
    std::fs::write(&file, stored.to_string()).unwrap();
    server.start_with(&[]);
    assert!(server.says(&["web", "link"]).starts_with(&format!("http://127.0.0.1:{}/", server.port)));
    assert!(server.open("https://duolo.example.com").is_err());
}

/// What reached the server before the connection was lost is done: the page can't tell, and is told so when it asks.
#[test]
fn what_was_typed_before_the_connection_was_lost_arrives() {
    let mut server = Server::new(ECHO);
    server.start();
    let mut watching = server.signed_in();
    watching.call("start_agent", terminal()).unwrap();
    watching.call("attach", terminal()).unwrap();
    watching.prints("ready");
    let mut typing = server.signed_in();
    for n in 0..400 {
        let params = with(terminal(), json!({ "data": format!("n{n}\r") }));
        let request = json!({ "id": n, "key": format!("k{n}"), "method": "write", "params": params });
        typing.socket.send(Message::text(request.to_string())).unwrap();
    }
    typing.socket.get_ref().shutdown(std::net::Shutdown::Write).unwrap();
    watching.prints("got n399");
}

/// A path printed in a terminal is taken from the folder its shell is in.
#[test]
fn a_path_is_taken_from_the_terminals_folder() {
    let mut server = Server::new("cd sub; echo ready; while true; do read -r line; done");
    let folder = server.dir.path().join("shop/wt1");
    std::fs::create_dir(folder.join("sub")).unwrap();
    std::fs::write(folder.join("a.txt"), "outer").unwrap();
    std::fs::write(folder.join("sub/a.txt"), "inner").unwrap();
    server.start();
    let mut browser = server.signed_in();
    browser.call("start_agent", terminal()).unwrap();
    browser.call("attach", terminal()).unwrap();
    browser.prints("ready");
    let asked = json!({ "path": "a.txt", "worktree": folder });
    let mut shows = |params: Value| browser.call("view_document", params).unwrap()["text"].to_string();
    assert!(shows(with(terminal(), asked.clone())).contains("inner"));
    // A file's own path in the task's folder.
    assert!(shows(with(with(terminal(), asked.clone()), json!({ "exact": true }))).contains("outer"));
    assert!(shows(asked).contains("outer"));
}

/// The picker takes a path as a shell does.
#[test]
fn the_picker_knows_the_home_folder() {
    let mut server = Server::new(ECHO);
    std::fs::create_dir(server.home().join("code")).unwrap();
    server.start();
    let mut browser = server.signed_in();
    let mut at = |path: Value| browser.call("list_folder", json!({ "path": path })).unwrap()["path"].clone();
    let home = at(Value::Null);
    let code = format!("{}/code", home.as_str().unwrap());
    assert_eq!(at("~".into()), home);
    for path in ["~/code", "code", &code] {
        assert_eq!(at(path.into()), code.as_str(), "{path}");
    }
}

/// Cancelling a clone leaves another page's alone.
#[test]
fn a_page_cancels_its_own_clone() {
    let mut server = Server::new(ECHO);
    server.start();
    // Takes connections and never says a word.
    let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = silent.local_addr().unwrap().port();
    let (mut a, mut b) = (server.signed_in(), server.signed_in());
    let clone = |browser: &mut Browser, page: &str| {
        let params = json!({ "url": format!("git://127.0.0.1:{port}/{page}.git"), "page": page, "progress": 1 });
        let request = json!({ "id": 90, "method": "clone_project", "params": params });
        browser.socket.send(Message::text(request.to_string())).unwrap();
        // Git runs.
        silent.accept().unwrap()
    };
    let ended = |browser: &mut Browser| browser.notes.iter().any(|n| n["id"] == 90);
    let _first = clone(&mut a, "a");
    let _second = clone(&mut b, "b");
    a.call("cancel_clone", json!({ "page": "a" })).unwrap();
    while !ended(&mut a) {
        let note = a.read(Instant::now() + WAIT).unwrap();
        a.notes.push(note);
    }
    std::thread::sleep(Duration::from_millis(500));
    b.call("hello", Value::Null).unwrap();
    assert!(!ended(&mut b), "{:?}", b.notes);
    // Also over another connection than it was started on.
    server.signed_in().call("cancel_clone", json!({ "page": "b" })).unwrap();
    while !ended(&mut b) {
        let note = b.read(Instant::now() + WAIT).unwrap();
        b.notes.push(note);
    }
}

/// A browser that opens another link stays the one it was, and the link is used up.
#[test]
fn a_browser_is_listed_once() {
    let mut server = Server::new(ECHO);
    server.start();
    let token = server.signed_in().hello["token"].clone();
    let code = server.code();
    let again = server.browser(json!({ "code": code, "token": token, "name": "Test browser" }));
    assert!(again.hello["ticket"].is_string());
    assert_eq!(server.says(&["web", "status"]).matches("Test browser").count(), 1);
    assert_eq!(server.browser(json!({ "code": code })).hello, json!({ "refused": true }));
}

/// `serve --web` is found in the help; what only the desktop starts isn't.
#[test]
fn the_help_shows_how_to_serve_browsers() {
    let server = Server::new(ECHO);
    let help = server.says(&["--help"]);
    assert!(help.lines().any(|line| line.trim_start().starts_with("serve ")), "{help}");
    let help = server.says(&["serve", "--help"]);
    assert!(help.contains("--web") && help.contains("--origin"), "{help}");
    for internal in ["--stdio", "--daemon", "--attach", "--replace"] {
        assert!(!help.contains(internal), "{help}");
    }
}

/// Alone, a browser's window decides the terminal's size, and what is typed gets there.
#[test]
fn a_task_is_worked_on_from_a_browser() {
    let mut server = Server::new(ECHO);
    server.start();
    let mut browser = server.signed_in();
    browser.wait_for("snapshot", |s| s["projects"][0]["tasks"][0]["id"] == 1);
    browser.call("start_agent", terminal()).unwrap();
    browser.call("attach", terminal()).unwrap();
    browser.prints("ready");
    browser.call("resize", with(terminal(), json!({ "rows": 31, "cols": 97 }))).unwrap();
    browser.size(31, 97);
    browser.prints("size 31 97");
    browser.call("write", with(terminal(), json!({ "data": "hello\r" }))).unwrap();
    browser.prints("got hello");
}

/// A desktop keeps its place and its terminal's size while a browser comes, looks and goes; only typing in the browser
/// makes the terminal its size, until someone types on the desktop.
#[test]
fn a_browser_leaves_the_desktop_alone() {
    let mut server = Server::new(ECHO);
    server.start();
    let desktop = server.desktop();
    desktop.remote.call("start_agent", terminal()).unwrap();
    desktop.remote.call("attach", terminal()).unwrap();
    desktop.remote.call("resize", with(terminal(), json!({ "rows": 40, "cols": 120 }))).unwrap();

    let mut browser = server.signed_in();
    browser.call("attach", terminal()).unwrap();
    browser.size(40, 120);
    browser.call("resize", with(terminal(), json!({ "rows": 30, "cols": 90 }))).unwrap();
    // Answers to a program's questions aren't typing.
    browser.call("write", with(terminal(), json!({ "data": "\u{1b}[1;1R" }))).unwrap();
    browser.call("diff_stat", json!({ "task": 1 })).unwrap();
    assert!(!browser.notes.iter().any(|n| n["method"] == "terminal-size"), "looking changed the size");

    browser.call("write", with(terminal(), json!({ "data": "a\r" }))).unwrap();
    browser.size(30, 90);
    desktop.agent(|agent| agent["browserFitted"] == true && agent["phoneWatching"].is_null());
    desktop.remote.call("write", with(terminal(), json!({ "data": "b\r" }))).unwrap();
    browser.size(40, 120);
    desktop.agent(|agent| agent["browserFitted"].is_null());

    browser.call("write", with(terminal(), json!({ "data": "c\r" }))).unwrap();
    browser.size(30, 90);
    drop(browser);
    desktop.agent(|agent| agent["browserFitted"].is_null());
    assert!(desktop.remote.call("status", Value::Null).is_ok());
}

/// A browser that stops reading loses only its own output.
#[test]
fn a_stalled_browser_holds_nobody_up() {
    let mut server = Server::new(FLOOD);
    server.start();
    let desktop = server.desktop();
    desktop.remote.call("start_agent", terminal()).unwrap();
    let mut stalled = server.signed_in();
    stalled.call("attach", terminal()).unwrap();
    let mut other = server.signed_in();
    other.call("attach", terminal()).unwrap();
    // From here on nothing reads `stalled`.
    desktop.remote.call("write", with(terminal(), json!({ "data": "flood\r" }))).unwrap();
    other.prints("got flood");
    desktop.remote.call("write", with(terminal(), json!({ "data": "after\r" }))).unwrap();
    other.prints("got after");
    // It catches up from what the terminal shows once it reads again.
    stalled.prints("got after");
}

/// Beside a daemon a desktop started, `serve --web` has that one serve browsers and takes over when it ends; stopped by
/// the system, the agents are there again in the next one.
#[test]
fn it_shares_the_daemon_and_takes_over() {
    let mut server = Server::new(ECHO);
    let desktop = server.desktop();
    desktop.remote.call("start_agent", terminal()).unwrap();
    server.start();
    let mut browser = server.signed_in();
    assert_eq!(
        browser.call("snapshot", Value::Null).unwrap()["projects"][0]["tasks"][0]["agents"][0]["status"],
        "running"
    );
    desktop.remote.call("shutdown", Value::Null).unwrap();
    while browser.read(Instant::now() + WAIT).is_some() {}
    server.wait_until_listening();
    let mut browser = server.signed_in();
    browser.call("start_agent", terminal()).unwrap();

    server.stop("-TERM");
    server.start();
    let mut browser = server.signed_in();
    browser.wait_for("snapshot", |s| s["projects"][0]["tasks"][0]["agents"][0]["status"] == "running");
}
