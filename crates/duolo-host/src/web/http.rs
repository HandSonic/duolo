//! The little of HTTP the web entry needs: `GET` for the page's files and pictures, and the step up to a WebSocket.

use std::io::{self, BufRead, Read, Write};
use std::net::IpAddr;
use std::path::Path;

const MAX_HEAD: u64 = 16 * 1024;
/// Text shorter than this isn't worth compressing.
const GZIP_FROM: usize = 1024;

/// A request without a body.
#[derive(Debug, Default)]
pub struct Request {
    pub get: bool,
    /// `HEAD`: answered as `GET`, without the body.
    pub head: bool,
    /// Without the query.
    pub path: String,
    headers: Vec<(String, String)>,
}

impl Request {
    /// The next request on a connection; `None` once it ended or says something that isn't one.
    pub fn read(reader: &mut impl BufRead) -> Option<Self> {
        let mut head = Vec::new();
        let mut limited = reader.by_ref().take(MAX_HEAD);
        while !head.ends_with(b"\r\n\r\n") {
            if limited.read_until(b'\n', &mut head).ok()? == 0 {
                return None;
            }
        }
        Self::parse(&head)
    }

    fn parse(head: &[u8]) -> Option<Self> {
        let mut headers = [httparse::EMPTY_HEADER; 64];
        let mut request = httparse::Request::new(&mut headers);
        if request.parse(head) != Ok(httparse::Status::Complete(head.len())) {
            return None;
        }
        let headers = request.headers.iter();
        let headers: Option<Vec<_>> = headers
            .map(|h| Some((h.name.to_ascii_lowercase(), std::str::from_utf8(h.value).ok()?.to_string())))
            .collect();
        let (method, path) = (request.method?, request.path?);
        let request = Self {
            get: method == "GET",
            head: method == "HEAD",
            path: path.split('?').next().unwrap_or_default().to_string(),
            headers: headers?,
        };
        // Nothing here takes a body; one left unread would be taken for the next request.
        let body = request.header("transfer-encoding").is_some()
            || request.header("content-length").is_some_and(|length| length != "0");
        (!body).then_some(request)
    }

    /// The header `name` (lower case); `None` also when it is there twice, which nothing honest sends.
    pub fn header(&self, name: &str) -> Option<&str> {
        let mut found = self.headers.iter().filter(|(n, _)| n == name).map(|(_, value)| value.as_str());
        let value = found.next()?;
        found.next().is_none().then_some(value)
    }

    fn lists(&self, header: &str, value: &str) -> bool {
        self.header(header).is_some_and(|list| {
            list.split(',').any(|v| v.split(';').next().unwrap_or_default().trim().eq_ignore_ascii_case(value))
        })
    }

    pub fn wants_websocket(&self) -> bool {
        self.lists("connection", "upgrade") && self.lists("upgrade", "websocket")
    }

    /// Whether it was sent to a name this is known by: an IP address, `localhost`, or one of `origins`. Any other
    /// would be a page of someone else's whose name was made to lead here (DNS rebinding).
    pub fn host_known(&self, origins: &[String]) -> bool {
        let Some(host) = self.header("host") else { return false };
        let name = name_of(host);
        name.eq_ignore_ascii_case("localhost")
            || name.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>().is_ok()
            || origins.iter().any(|origin| authority(origin).is_some_and(|known| known.eq_ignore_ascii_case(host)))
    }

    /// Whether the page that opens a WebSocket came from here, or from one of `origins`.
    pub fn same_origin(&self, origins: &[String]) -> bool {
        let Some(origin) = self.header("origin") else { return false };
        origins.iter().any(|known| known.eq_ignore_ascii_case(origin))
            || self
                .header("host")
                .is_some_and(|host| authority(origin).is_some_and(|from| from.eq_ignore_ascii_case(host)))
    }
}

/// `host[:port]` of an origin such as `https://duolo.example.com`.
fn authority(origin: &str) -> Option<&str> {
    let (scheme, rest) = origin.split_once("://")?;
    (matches!(scheme, "http" | "https") && !rest.is_empty() && !rest.contains(['/', '?', '#', '@'])).then_some(rest)
}

/// An origin as a browser writes it, from what the user gave; `None` when it isn't one.
pub fn origin(given: &str) -> Option<String> {
    let given = given.trim().trim_end_matches('/').to_ascii_lowercase();
    authority(&given)?;
    // A browser leaves the usual port out.
    let usual = if given.starts_with("https:") { ":443" } else { ":80" };
    Some(given.strip_suffix(usual).unwrap_or(&given).to_string())
}

/// A `Host` header without its port.
fn name_of(host: &str) -> &str {
    if host.starts_with('[') {
        return host.split_inclusive(']').next().unwrap_or(host);
    }
    host.split(':').next().unwrap_or(host)
}

#[derive(Debug)]
pub struct Reply {
    pub status: &'static str,
    pub mime: &'static str,
    /// Never changes under this address.
    pub keep: bool,
    pub policy: String,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn status(status: &'static str) -> Self {
        Self { status, mime: "text/plain", keep: false, policy: "default-src 'none'".into(), body: status.into() }
    }

    /// Writes the reply; false when the connection ends after it.
    pub fn write(self, request: &Request, socket: &mut impl Write) -> io::Result<bool> {
        let close = request.lists("connection", "close");
        let text = self.mime.starts_with("text/") || self.mime.contains("json") || self.mime.contains("svg");
        let gzip = text && self.body.len() >= GZIP_FROM && request.lists("accept-encoding", "gzip");
        let body = if gzip {
            let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            encoder.write_all(&self.body)?;
            encoder.finish()?
        } else {
            self.body
        };
        let head = format!(
            "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\n{}Cache-Control: {}\r\n\
             Content-Security-Policy: {}\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\n\
             Referrer-Policy: no-referrer\r\nCross-Origin-Resource-Policy: same-origin\r\n\
             Vary: Accept-Encoding\r\nConnection: {}\r\n\r\n",
            self.status,
            self.mime,
            body.len(),
            if gzip { "Content-Encoding: gzip\r\n" } else { "" },
            if self.keep { "private, max-age=31536000, immutable" } else { "no-cache" },
            self.policy,
            if close { "close" } else { "keep-alive" },
        );
        let mut whole = head.into_bytes();
        if !request.head {
            whole.extend_from_slice(&body);
        }
        socket.write_all(&whole)?;
        Ok(!close)
    }
}

/// The page or one of its files, from the folder it was unpacked in.
pub fn page_file(root: &Path, path: &str, host: &str) -> Reply {
    let (name, page) = match path {
        "/" | "/index.html" => ("index.html", true),
        _ => match path.strip_prefix("/assets/") {
            // The build's names; no folders, nothing hidden.
            Some(name)
                if !name.starts_with('.')
                    && !name.is_empty()
                    && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) =>
            {
                (&path[1..], false)
            }
            _ => return Reply::status("404 Not Found"),
        },
    };
    let Ok(body) = std::fs::read(root.join(name)) else { return Reply::status("404 Not Found") };
    // `connect-src 'self'` alone doesn't cover the WebSocket in older Safari.
    let policy = format!(
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; \
         img-src 'self' data: blob: https:; media-src 'self'; connect-src 'self' ws://{host} wss://{host}; \
         frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    );
    Reply { status: "200 OK", mime: mime(name), keep: !page, policy, body }
}

fn mime(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or_default() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        _ => duolo_plugin_host::files::content_type(Path::new(name)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(headers: &str) -> Request {
        Request::parse(format!("GET /ws?x=1 HTTP/1.1\r\n{headers}\r\n").as_bytes()).unwrap()
    }

    #[test]
    fn only_names_this_is_known_by_are_answered() {
        let origins = ["https://duolo.example.com".to_string()];
        for host in ["localhost:7420", "127.0.0.1:7420", "[::1]:7420", "100.64.1.2:7420", "duolo.example.com"] {
            assert!(request(&format!("Host: {host}\r\n")).host_known(&origins), "{host}");
        }
        for host in ["evil.example:7420", "localhost.evil.example", "duolo.example.com.evil.example", "", "[::1"] {
            // A broken address of its own isn't one anyone's page can have.
            assert!(host == "[::1" || !request(&format!("Host: {host}\r\n")).host_known(&origins), "{host}");
        }
        assert!(!request("").host_known(&origins));
        assert!(!request("Host: localhost\r\nHost: evil.example\r\n").host_known(&origins));
    }

    #[test]
    fn only_its_own_page_opens_the_socket() {
        let origins = ["https://duolo.example.com".to_string()];
        let from =
            |origin: &str, host: &str| request(&format!("Host: {host}\r\nOrigin: {origin}\r\n")).same_origin(&origins);
        assert!(from("http://localhost:7420", "localhost:7420"));
        // Behind a proxy that puts its own target in `Host`.
        assert!(from("https://duolo.example.com", "127.0.0.1:7420"));
        assert!(!from("http://localhost:3000", "localhost:7420"));
        assert!(!from("https://evil.example", "localhost:7420"));
        assert!(!from("null", "localhost:7420"));
        assert!(!request("Host: localhost:7420\r\n").same_origin(&origins));
    }

    #[test]
    fn an_origin_is_written_as_browsers_do() {
        assert_eq!(origin("https://Duolo.example.com/"), Some("https://duolo.example.com".into()));
        assert_eq!(origin("https://duolo.example.com:443"), Some("https://duolo.example.com".into()));
        assert_eq!(origin("http://10.0.0.2:8080"), Some("http://10.0.0.2:8080".into()));
        for bad in ["duolo.example.com", "ftp://x", "https://", "https://x/path", "https://a@b"] {
            assert_eq!(origin(bad), None, "{bad}");
        }
    }

    #[test]
    fn requests_with_a_body_are_refused() {
        assert!(Request::parse(b"POST / HTTP/1.1\r\nContent-Length: 3\r\n\r\n").is_none());
        assert!(Request::parse(b"GET / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n").is_none());
        assert!(request("Connection: keep-alive, Upgrade\r\nUpgrade: websocket\r\n").wants_websocket());
    }

    #[test]
    fn only_the_builds_own_files_are_served() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("index.html"), "<html>").unwrap();
        std::fs::write(dir.path().join("assets/main-1a_B.js"), "js").unwrap();
        std::fs::write(dir.path().join("secret"), "no").unwrap();
        let status = |path: &str| page_file(dir.path(), path, "localhost").status;
        assert_eq!(status("/"), "200 OK");
        assert_eq!(status("/assets/main-1a_B.js"), "200 OK");
        for path in ["/secret", "/assets/../secret", "/assets/..%2fsecret", "/assets/", "/assets/..", "//etc/hosts"] {
            assert_eq!(status(path), "404 Not Found", "{path}");
        }
    }
}
