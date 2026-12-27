//! HTML pages of a task with their scripts running, for the side panel's preview: a small HTTP server on this
//! computer. Each folder gets a port, so its pages are of an origin of their own: not the app's, and not each other's.
//!
//! A page can come from an agent or a stranger's repository, and any website open in a browser can send requests to a
//! local port. So the path starts with a token nobody can guess, the `Host` must be this address (no name that
//! somebody points here), and only files that pages are made of are served, none of them hidden (`.env`, `.git/`).
//! A page may load and send nothing elsewhere: what it reads of the task stays here (`Site::policy`; the UI keeps it
//! from going elsewhere itself, see app/src/components/PageFrame.tsx).
//! Such an origin can't call Duolo's commands: Tauri refuses all but the app's own. On Windows, where the webview
//! tells frames how to call them, the UI also gives the page no origin at all (see `pageSandbox` in
//! app/src/lib/platform.ts).

use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use duolo_plugin_host::files::{inside, split_request, FileError};
use tauri::http::{header, HeaderValue, Response, StatusCode};

use crate::documents::{extension, serve, status, web_type};

/// How many folders are served at once; the one opened longest ago makes room.
const MAX_FOLDERS: usize = 16;
/// Requests answered at once for a folder: webviews ask for six at a time.
const MAX_AT_ONCE: usize = 32;
/// How many folders of pages are remembered for a site.
const MAX_SHOWN: usize = 8;
const MAX_HEAD: u64 = 32 * 1024;
const TIMEOUT: Duration = Duration::from_secs(10);
/// How long a site is waited for before the browser shows it unasked.
const ASK_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug)]
struct Site {
    token: String,
    folder: PathBuf,
    /// Pages can read data next to them (JSON, text). Only in a task's folder: elsewhere (say Downloads) those files
    /// aren't the page's, and a browser doesn't let a page opened from a disk read them either.
    data: bool,
    port: u16,
    /// The folders of the pages shown last, the latest first: where `/assets/app.js` is looked for.
    shown: Mutex<Vec<String>>,
    closed: AtomicBool,
    answering: AtomicUsize,
}

impl Drop for Pages {
    fn drop(&mut self) {
        // The last one: the threads have the sites, not this.
        if let Some(sites) = Arc::get_mut(&mut self.0) {
            sites.get_mut().unwrap_or_else(|p| p.into_inner()).iter().for_each(|site| site.close());
        }
    }
}

/// The folders served.
#[derive(Debug, Clone, Default)]
pub struct Pages(Arc<Mutex<Vec<Arc<Site>>>>);

impl Pages {
    /// Where `file` in `folder` is served from now on, with the `data` next to it or without.
    pub fn url(&self, folder: &Path, file: &str, data: bool) -> io::Result<String> {
        let mut sites = self.0.lock().unwrap_or_else(|p| p.into_inner());
        // The latest one last.
        let site = match sites.iter().position(|site| site.folder == folder && site.data == data) {
            Some(at) => sites.remove(at),
            None => Site::open(folder, data)?,
        };
        sites.push(site.clone());
        if sites.len() > MAX_FOLDERS {
            sites.remove(0).close();
        }
        let path: Vec<String> = file.split('/').map(encode).collect();
        Ok(format!("http://127.0.0.1:{}/{}/{}", site.port, site.token, path.join("/")))
    }
}

/// A name as it is written in an address.
fn encode(name: &str) -> String {
    let plain = |b: u8| b.is_ascii_alphanumeric() || b"-_.~".contains(&b);
    name.bytes().map(|b| if plain(b) { char::from(b).to_string() } else { format!("%{b:02X}") }).collect()
}

/// A request's first line and the headers that matter.
struct Asked {
    path: String,
    head_only: bool,
    host: String,
    referer: Option<String>,
    range: Option<String>,
}

impl Site {
    fn open(folder: &Path, data: bool) -> io::Result<Arc<Self>> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let site = Arc::new(Self {
            token: uuid::Uuid::new_v4().simple().to_string(),
            folder: folder.to_path_buf(),
            data,
            port: listener.local_addr()?.port(),
            shown: Mutex::default(),
            closed: AtomicBool::new(false),
            answering: AtomicUsize::new(0),
        });
        let serving = site.clone();
        std::thread::Builder::new().name("duolo-pages".into()).spawn(move || serving.listen(&listener))?;
        Ok(site)
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Relaxed);
        // Wakes the thread, which then lets go of the port.
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, self.port));
        let _ = TcpStream::connect_timeout(&address, Duration::from_millis(200));
    }

    fn listen(self: &Arc<Self>, listener: &TcpListener) {
        for stream in listener.incoming() {
            if self.closed.load(Ordering::Relaxed) {
                return;
            }
            let Ok(stream) = stream else {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            };
            if self.answering.fetch_add(1, Ordering::Relaxed) >= MAX_AT_ONCE {
                self.answering.fetch_sub(1, Ordering::Relaxed);
                continue;
            }
            let site = self.clone();
            std::thread::spawn(move || {
                let _ = site.talk(stream);
                site.answering.fetch_sub(1, Ordering::Relaxed);
            });
        }
    }

    fn talk(&self, stream: TcpStream) -> io::Result<()> {
        stream.set_read_timeout(Some(TIMEOUT))?;
        stream.set_write_timeout(Some(TIMEOUT))?;
        let mut reader = BufReader::new(stream);
        let (response, head_only) = match ask(&mut reader)? {
            Some(asked) => (self.answer(&asked), asked.head_only),
            None => (status(StatusCode::BAD_REQUEST), false),
        };
        let mut head = format!("HTTP/1.1 {}\r\n", response.status());
        for (name, value) in response.headers() {
            head.push_str(&format!("{name}: {}\r\n", value.to_str().unwrap_or_default()));
        }
        head.push_str(&format!("content-length: {}\r\nconnection: close\r\n\r\n", response.body().len()));
        let mut stream = reader.into_inner();
        stream.write_all(head.as_bytes())?;
        if !head_only {
            stream.write_all(response.body())?;
        }
        stream.flush()
    }

    fn answer(&self, asked: &Asked) -> Response<Vec<u8>> {
        if asked.host != format!("127.0.0.1:{}", self.port) {
            return status(StatusCode::FORBIDDEN);
        }
        let path = asked.path.split(['?', '#']).next().unwrap_or_default();
        let found = match split_request(path) {
            Some((token, file)) if token == self.token => {
                let file = if file.ends_with('/') { format!("{file}index.html") } else { file };
                let found = self.file(&file);
                if matches!(found, Ok((_, "text/html" | "application/xhtml+xml"))) {
                    self.remember(file.rsplit_once('/').map_or("", |(folder, _)| folder));
                }
                found
            }
            _ => self.top_of_site(asked, path).ok_or(StatusCode::NOT_FOUND),
        };
        let (path, mime) = match found {
            Ok(found) => found,
            Err(code) => return status(code),
        };
        let Ok(mut response) = serve(&path, mime, asked.range.as_deref()) else {
            return status(StatusCode::NOT_FOUND);
        };
        // In place of the one that keeps scripts from running where pages are of the app's own origin; here they may.
        response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, self.policy());
        response
    }

    /// The page's scripts can read the task's files, so nothing of it goes to another server, nor comes from one.
    fn policy(&self) -> HeaderValue {
        // Not `'self'`: a page without an origin (on Windows) has none.
        let own = format!("http://127.0.0.1:{}", self.port);
        let policy = format!(
            "default-src {own} data: blob: 'unsafe-inline' 'unsafe-eval'; form-action {own}; base-uri {own}; \
             object-src 'none'"
        );
        HeaderValue::try_from(policy).expect("plain text")
    }

    fn remember(&self, folder: &str) {
        let mut shown = self.shown.lock().unwrap_or_else(|p| p.into_inner());
        shown.retain(|known| known != folder);
        shown.insert(0, folder.to_string());
        shown.truncate(MAX_SHOWN);
    }

    fn page_type(&self, path: &Path) -> Option<&'static str> {
        data_type(path).filter(|_| self.data).or_else(|| code_type(path))
    }

    fn file(&self, file: &str) -> Result<(PathBuf, &'static str), StatusCode> {
        let hidden = file.split('/').any(|name| name.starts_with('.'));
        let mime = self.page_type(Path::new(file)).filter(|_| !hidden).ok_or(StatusCode::FORBIDDEN)?;
        match inside(&self.folder, file) {
            // Again on the file itself: a link `data.json` can point at anything in the folder.
            Ok(path) => {
                let root = self.folder.canonicalize().map_err(|_| StatusCode::NOT_FOUND)?;
                let own = path.strip_prefix(&root).unwrap_or(&path);
                let hidden = own.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.'));
                if hidden || self.page_type(&path).is_none() {
                    return Err(StatusCode::FORBIDDEN);
                }
                Ok((path, mime))
            }
            Err(FileError::Outside) => Err(StatusCode::FORBIDDEN),
            Err(_) => Err(StatusCode::NOT_FOUND),
        }
    }

    /// `/assets/app.js`, as built sites say it: from the top of the site, which is the nearest folder above the page
    /// that has it. WebKit doesn't say which page asks, only that it is one from here, so the pages shown last are
    /// tried. Without the token, another user's program could ask the same: it gets no data, and never the token.
    fn top_of_site(&self, asked: &Asked, path: &str) -> Option<(PathBuf, &'static str)> {
        let rest = asked.referer.as_deref()?.strip_prefix(&format!("http://127.0.0.1:{}", self.port))?;
        if !rest.is_empty() && !rest.starts_with('/') {
            return None;
        }
        let (_, name) = split_request(&format!("/top{path}"))?;
        code_type(Path::new(&name))?;
        let shown = self.shown.lock().unwrap_or_else(|p| p.into_inner()).clone();
        shown.iter().find_map(|page| {
            let above = std::iter::successors(Some(page.as_str()), |folder| {
                (!folder.is_empty()).then(|| folder.rsplit_once('/').map_or("", |(above, _)| above))
            });
            let mut files =
                above.map(|folder| if folder.is_empty() { name.clone() } else { format!("{folder}/{name}") });
            files.find_map(|file| self.file(&file).ok()).filter(|(path, _)| code_type(path).is_some())
        })
    }
}

/// Reads a request; None for what no page sends.
fn ask(reader: &mut BufReader<TcpStream>) -> io::Result<Option<Asked>> {
    let mut lines = reader.by_ref().take(MAX_HEAD).lines();
    let first = lines.next().transpose()?.unwrap_or_default();
    let mut words = first.split(' ');
    let (method, path) = (words.next().unwrap_or_default(), words.next().unwrap_or_default());
    if !matches!(method, "GET" | "HEAD") || !path.starts_with('/') {
        return Ok(None);
    }
    let mut asked =
        Asked { path: path.into(), head_only: method == "HEAD", host: String::new(), referer: None, range: None };
    for line in lines {
        let line = line?;
        if line.is_empty() {
            return Ok(Some(asked));
        }
        let Some((name, value)) = line.split_once(':') else { continue };
        let value = value.trim().to_string();
        match name.to_ascii_lowercase().as_str() {
            "host" => asked.host = value,
            "referer" => asked.referer = Some(value),
            "range" => asked.range = Some(value),
            _ => {}
        }
    }
    Ok(None)
}

/// Scripts and what else pages are made of.
fn code_type(path: &Path) -> Option<&'static str> {
    Some(match extension(path).as_str() {
        "js" | "mjs" | "cjs" => "text/javascript",
        "webmanifest" => "application/manifest+json",
        "wasm" => "application/wasm",
        "vtt" => "text/vtt",
        "gltf" => "model/gltf+json",
        "glb" => "model/gltf-binary",
        _ => return web_type(path),
    })
}

/// What scripts read.
fn data_type(path: &Path) -> Option<&'static str> {
    Some(match extension(path).as_str() {
        "json" | "map" | "geojson" | "topojson" => "application/json",
        "xml" => "text/xml",
        "txt" | "md" => "text/plain",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        _ => return None,
    })
}

/// Whether a site lets other pages show it in a frame, asked before the side panel's browser does: a frame it refuses
/// stays empty without a word. False also when it can't be told; an error when nothing answers there.
pub fn refuses_frames(url: &str) -> anyhow::Result<bool> {
    let mut config = ureq::Agent::config_builder()
        .timeout_global(Some(ASK_TIMEOUT))
        // A page may well be shown with a 404.
        .http_status_as_error(false);
    if is_this_computer(url) {
        // To a proxy (`http_proxy` in the user's shell) that is itself.
        config = config.proxy(None);
    }
    let agent: ureq::Agent = config.build().into();
    let response = agent.get(url).call()?;
    let said = |name: &str| {
        let values = response.headers().get_all(name).iter();
        values.filter_map(|v| v.to_str().ok()).collect::<Vec<_>>().join(",").to_ascii_lowercase()
    };
    let policies = said("content-security-policy");
    let mut ancestors =
        policies.split([';', ',']).filter_map(|directive| directive.trim().strip_prefix("frame-ancestors")).peekable();
    if ancestors.peek().is_some() {
        // The app's window is `tauri://localhost`. `*` stands for web pages only: WebKit refuses it to the window too.
        return Ok(!ancestors.all(|sources| sources.split_whitespace().any(|source| source.starts_with("tauri:"))));
    }
    let options = said("x-frame-options");
    Ok(options.contains("deny") || options.contains("sameorigin"))
}

fn is_this_computer(url: &str) -> bool {
    let Some(host) = url.parse::<tauri::http::Uri>().ok().and_then(|url| url.host().map(str::to_ascii_lowercase))
    else {
        return false;
    };
    let ip = host.trim_matches(['[', ']']).parse::<std::net::IpAddr>();
    host == "localhost" || host.ends_with(".localhost") || ip.is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Pages) {
        let dir = tempfile::tempdir().unwrap();
        for (name, bytes) in [
            ("site/dist/index.html", "<script src=/assets/app.js></script>"),
            ("site/dist/assets/app.js", "run()"),
            ("site/data one.json", "{}"),
            (".env", "SECRET=1"),
            (".git/config.json", "{}"),
            ("secret.pem", "KEY"),
        ] {
            let path = dir.path().join("work").join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, bytes).unwrap();
        }
        std::fs::write(dir.path().join("outside.js"), "x").unwrap();
        (dir, Pages::default())
    }

    /// The status, the headers and the body.
    fn send(port: u16, path: &str, host: &str, more: &str) -> (u16, String, String) {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        write!(stream, "GET {path} HTTP/1.1\r\nHost: {host}\r\n{more}\r\n").unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        let (head, body) = answer.split_once("\r\n\r\n").unwrap();
        (head.split(' ').nth(1).unwrap().parse().unwrap(), head.to_string(), body.to_string())
    }

    fn parts(url: &str) -> (u16, String, String) {
        let rest = url.strip_prefix("http://").unwrap();
        let (host, path) = rest.split_once('/').unwrap();
        (host.rsplit_once(':').unwrap().1.parse().unwrap(), host.to_string(), format!("/{path}"))
    }

    #[test]
    fn a_page_gets_its_scripts_wherever_it_says_they_are() {
        let (dir, pages) = setup();
        let url = pages.url(&dir.path().join("work"), "site/dist/index.html", true).unwrap();
        let (port, host, path) = parts(&url);
        let (code, head, body) = send(port, &path, &host, "");
        assert!(code == 200 && head.contains("text/html") && body.contains("<script"), "{head}");
        assert!(head.contains(&format!("default-src http://{host} data: blob: 'unsafe-inline'")), "{head}");
        // All that WebKit says of a page in a frame is where it is from.
        let from = format!("Referer: http://{host}/\r\n");
        let (code, head, body) = send(port, "/assets/app.js?v=1", &host, &from);
        assert!(code == 200 && head.contains("text/javascript") && body == "run()", "{head}");
        assert_eq!(send(port, "/assets/gone.js", &host, &from).0, 404);
        assert_eq!(send(port, "/data%20one.json", &host, &from).0, 404, "no data without the token");
        for other in ["", "Referer: http://attacker.example/\r\n", &format!("Referer: http://{host}0/\r\n")] {
            assert_eq!(send(port, "/assets/app.js", &host, other).0, 404, "{other}");
        }
        let (port, host, path) = parts(&pages.url(&dir.path().join("work"), "site/data one.json", true).unwrap());
        assert_eq!(send(port, &path, &host, "").2, "{}");
    }

    #[test]
    fn nobody_else_gets_anything_and_a_page_only_what_pages_are_made_of() {
        let (dir, pages) = setup();
        let work = dir.path().join("work");
        let (port, host, path) = parts(&pages.url(&work, "site/dist/index.html", true).unwrap());
        assert_eq!(send(port, &path, "attacker.example", "").0, 403, "a name pointed here");
        assert_eq!(send(port, "/site/dist/index.html", &host, "").0, 404, "without the token");
        let token = path.split('/').nth(1).unwrap().to_string();
        #[cfg(unix)]
        std::os::unix::fs::symlink(work.join(".git/config.json"), work.join("link.json")).unwrap();
        for file in [".env", ".git/config.json", "secret.pem", "../outside.js", "%2e%2e/outside.js"] {
            assert_eq!(send(port, &format!("/{token}/{file}"), &host, "").0, 403, "{file}");
        }
        #[cfg(unix)]
        assert_eq!(send(port, &format!("/{token}/link.json"), &host, "").0, 403, "a link to a hidden file");
    }

    #[test]
    fn a_page_outside_a_task_runs_but_cant_read_the_files_next_to_it() {
        let (dir, pages) = setup();
        let site = dir.path().join("work/site");
        let (port, host, path) = parts(&pages.url(&site, "data one.json", false).unwrap());
        assert_eq!(send(port, &path, &host, "").0, 403);
        let (port, host, path) = parts(&pages.url(&site, "dist/assets/app.js", false).unwrap());
        assert_eq!(send(port, &path, &host, "").0, 200);
    }

    #[test]
    fn folders_have_ports_of_their_own_and_old_ones_make_room() {
        let (dir, pages) = setup();
        let folder = |n: usize| {
            let folder = dir.path().join(format!("f{n}"));
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(folder.join("a.html"), "a").unwrap();
            folder
        };
        let first = parts(&pages.url(&folder(0), "a.html", true).unwrap());
        let second = parts(&pages.url(&folder(1), "a.html", true).unwrap());
        assert_ne!(first.0, second.0);
        assert_eq!(parts(&pages.url(&folder(0), "a.html", true).unwrap()), first, "the same again");
        (2..=MAX_FOLDERS).for_each(|n| drop(pages.url(&folder(n), "a.html", true).unwrap()));
        assert_eq!(send(first.0, &first.2, &first.1, "").0, 200);
        let deadline = std::time::Instant::now() + TIMEOUT;
        while TcpStream::connect((Ipv4Addr::LOCALHOST, second.0)).is_ok() {
            assert!(std::time::Instant::now() < deadline, "the port is let go");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_site_that_refuses_frames_is_known() {
        let answer = |headers: &'static str| {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            std::thread::spawn(move || {
                let (stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream);
                let _ = ask(&mut reader);
                let mut stream = reader.into_inner();
                let _ = write!(stream, "HTTP/1.1 404 Not Found\r\n{headers}Content-Length: 0\r\n\r\n");
            });
            refuses_frames(&format!("http://127.0.0.1:{port}/")).unwrap()
        };
        assert!(!answer(""));
        assert!(answer("X-Frame-Options: SAMEORIGIN\r\n"));
        assert!(answer("Content-Security-Policy: default-src *; frame-ancestors 'self'\r\n"));
        assert!(answer("Content-Security-Policy: frame-ancestors *\r\n"), "not for an app's window");
        let allowed = "Content-Security-Policy: frame-ancestors 'self' tauri://localhost\r\nX-Frame-Options: DENY\r\n";
        assert!(!answer(allowed), "the older header doesn't count then");
        assert!(refuses_frames("http://127.0.0.1:1/").is_err());
        for (url, here) in [
            ("http://localhost:3000/a", true),
            ("http://app.LOCALHOST/", true),
            ("http://127.0.0.2:1/", true),
            ("http://[::1]:5173/", true),
            ("http://0.0.0.0:80/", true),
            ("https://localhost.example.com/", false),
            ("http://192.168.1.2/", false),
        ] {
            assert_eq!(is_this_computer(url), here, "{url}");
        }
    }
}
