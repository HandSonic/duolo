//! A browser's WebSocket as the lines `duolo serve` speaks: a message is a line of [`crate::rpc`].
//!
//! Reading and writing block, each on its own thread. The reading side answers pings and the closing handshake, so both
//! write; each writes whole frames, under one lock.

use std::io::{self, BufReader, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tungstenite::protocol::frame::coding::{Data, OpCode};
use tungstenite::protocol::frame::Frame;
use tungstenite::protocol::{Role, WebSocketConfig};
use tungstenite::{Message, WebSocket};

/// The most a browser may send at once: pictures and pasted files, in base64.
const MAX_MESSAGE: usize = 32 * 1024 * 1024;
/// The most it may send before it signed in.
const MAX_FIRST: usize = 16 * 1024;
/// Longer messages are compressed (as the phone's are, docs/mobile.md): a snapshot of many tasks is half a megabyte.
const DEFLATE_FROM: usize = 4 * 1024;
/// Sent by the page every 15 seconds, for it to notice a network that went away without a word.
pub const PING: &str = "ping";
/// How many times in a row a silent browser is asked before it counts as gone.
const ASKS: u8 = 2;

/// The connection's reading side. Until someone signed in, all of a request has to come within a moment: with a limit on
/// each read only, a stranger could hold the connection with a byte now and then.
#[derive(Debug)]
pub struct Timed {
    pub stream: TcpStream,
    until: Option<Instant>,
}

impl Timed {
    pub fn new(stream: TcpStream) -> Self {
        Self { stream, until: None }
    }

    /// What is read from here on has to come within `limit`, all of it.
    pub fn within(&mut self, limit: Duration) {
        self.until = Some(Instant::now() + limit);
    }

    /// From here on only each read is limited.
    fn each(&mut self, limit: Duration) -> io::Result<()> {
        self.until = None;
        self.stream.set_read_timeout(Some(limit))
    }
}

impl Read for Timed {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if let Some(until) = self.until {
            let left = until.checked_duration_since(Instant::now()).filter(|left| !left.is_zero());
            self.stream.set_read_timeout(Some(left.ok_or(io::ErrorKind::TimedOut)?))?;
        }
        self.stream.read(buffer)
    }
}

/// The socket's writing half, which both sides take a whole frame at a time.
#[derive(Debug, Clone)]
struct Writing(Arc<Mutex<TcpStream>>);

impl Write for Writing {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).write_all(bytes)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct Both {
    reading: BufReader<Timed>,
    writing: Writing,
}

impl Read for Both {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.reading.read(buffer)
    }
}

impl Write for Both {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.writing.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// What the browser sends, a line per message; it ends with the connection.
pub struct Lines {
    socket: WebSocket<Both>,
    line: io::Cursor<Vec<u8>>,
    /// Answers a [`PING`].
    pong: Box<dyn FnMut() + Send>,
    /// How often it may still be asked whether it is there.
    asks: u8,
}

impl std::fmt::Debug for Lines {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Lines")
    }
}

/// What is written to the browser: a message per line, sent when flushed. Dropping it closes the connection.
#[derive(Debug)]
pub struct Frames {
    writing: Writing,
    line: Vec<u8>,
    /// Whether the browser can undo it: Safari before 16.4 can't.
    pub deflate: bool,
}

/// The two halves of a connection that has just become a WebSocket.
pub fn halves(reading: BufReader<Timed>) -> io::Result<(Lines, Frames)> {
    let writing = Writing(Arc::new(Mutex::new(reading.get_ref().stream.try_clone()?)));
    let config = WebSocketConfig::default().max_message_size(Some(MAX_FIRST)).max_frame_size(Some(MAX_FIRST));
    let both = Both { reading, writing: writing.clone() };
    let socket = WebSocket::from_raw_socket(both, Role::Server, Some(config));
    let lines = Lines { socket, line: io::Cursor::default(), pong: Box::new(|| {}), asks: 0 };
    Ok((lines, Frames { writing, line: Vec::new(), deflate: false }))
}

impl Lines {
    pub fn on_ping(&mut self, pong: impl FnMut() + Send + 'static) {
        self.pong = Box::new(pong);
    }

    /// The message that signs in. Whoever says anything else is no page of ours.
    pub fn first(&mut self) -> Option<String> {
        match self.socket.read() {
            Ok(Message::Text(text)) => Some(text.as_str().to_string()),
            _ => None,
        }
    }

    /// It signed in: it may send large messages, and isn't ended for being silent. After `silence` the browser is sent a
    /// WebSocket ping, which it answers by itself, also for a hidden page whose timers it holds back.
    pub fn keep(&mut self, silence: Duration) -> io::Result<()> {
        self.asks = ASKS;
        self.socket.set_config(|config| {
            config.max_message_size = Some(MAX_MESSAGE);
            config.max_frame_size = Some(MAX_MESSAGE);
        });
        self.socket.get_mut().reading.get_mut().each(silence)
    }

    /// The next message; `None` once the connection ended.
    pub fn next(&mut self) -> Option<String> {
        loop {
            let read = self.socket.read();
            if read.is_ok() {
                self.asks = ASKS;
            }
            match read {
                Err(tungstenite::Error::Io(err))
                    if matches!(err.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) =>
                {
                    self.asks = self.asks.checked_sub(1)?;
                    self.socket.send(Message::Ping(Default::default())).ok()?;
                }
                Ok(Message::Text(text)) if text.as_str() == PING => (self.pong)(),
                Ok(Message::Text(text)) => return Some(text.as_str().to_string()),
                Ok(Message::Close(_)) | Err(_) => return None,
                Ok(_) => {}
            }
        }
    }
}

impl Read for Lines {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let read = self.line.read(buffer)?;
        if read > 0 || buffer.is_empty() {
            return Ok(read);
        }
        let Some(message) = self.next() else { return Ok(0) };
        let mut line = message.into_bytes();
        line.push(b'\n');
        self.line = io::Cursor::new(line);
        self.line.read(buffer)
    }
}

impl Write for Frames {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.line.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        let mut line = std::mem::take(&mut self.line);
        if line.last() == Some(&b'\n') {
            line.pop();
        }
        if line.is_empty() {
            return Ok(());
        }
        let (kind, data) = if self.deflate && line.len() > DEFLATE_FROM {
            let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
            encoder.write_all(&line)?;
            (Data::Binary, encoder.finish()?)
        } else {
            (Data::Text, line)
        };
        let mut frame = Vec::with_capacity(data.len() + 16);
        Frame::message(data, OpCode::Data(kind), true).format(&mut frame).map_err(io::Error::other)?;
        self.writing.write_all(&frame)
    }
}

impl Drop for Frames {
    fn drop(&mut self) {
        let mut frame = Vec::new();
        if Frame::close(None).format(&mut frame).is_ok() {
            let _ = self.writing.write_all(&frame);
        }
        // Ends the reading side too.
        let _ = self.writing.0.lock().unwrap_or_else(|p| p.into_inner()).shutdown(Shutdown::Both);
    }
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::time::Duration;

    use super::*;

    const SHORT: Duration = Duration::from_millis(50);

    fn connected() -> (Lines, Frames, WebSocket<TcpStream>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let browser = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let mut stream = Timed::new(listener.accept().unwrap().0);
        stream.within(SHORT * 4);
        let (lines, frames) = halves(BufReader::new(stream)).unwrap();
        (lines, frames, WebSocket::from_raw_socket(browser, Role::Client, None))
    }

    /// A hidden page says nothing for a minute; the browser answers for it.
    #[test]
    fn a_silent_page_stays_while_its_browser_answers() {
        let (mut lines, _frames, mut browser) = connected();
        lines.keep(SHORT).unwrap();
        let page = std::thread::spawn(move || {
            for _ in 0..10 {
                assert!(matches!(browser.read(), Ok(Message::Ping(_))));
                browser.flush().unwrap();
            }
            browser.send(Message::text("still here")).unwrap();
            browser
        });
        assert_eq!(lines.next().as_deref(), Some("still here"));
        drop(page.join().unwrap());
    }

    #[test]
    fn a_browser_that_answers_nothing_is_gone() {
        let (mut lines, _frames, _browser) = connected();
        lines.keep(SHORT).unwrap();
        assert_eq!(lines.next(), None);
    }

    /// Keeping the connection busy buys a stranger no time.
    #[test]
    fn a_stranger_has_a_moment_to_sign_in() {
        let (mut lines, frames, browser) = connected();
        let mut raw = browser.get_ref().try_clone().unwrap();
        let start = Instant::now();
        let trickle = std::thread::spawn(move || {
            // A frame of 100 bytes, one at a time.
            let _ = raw.write_all(&[0x81, 0x80 | 100, 0, 0, 0, 0]);
            while raw.write_all(b"x").is_ok() && start.elapsed() < SHORT * 40 {
                std::thread::sleep(SHORT / 2);
            }
        });
        assert_eq!(lines.first(), None);
        assert!(start.elapsed() < SHORT * 30, "{:?}", start.elapsed());
        drop((lines, frames));
        trickle.join().unwrap();
    }

    /// Before signing in one short message is read; after it, large ones.
    #[test]
    fn a_stranger_says_one_short_thing() {
        let large = "x".repeat(MAX_FIRST + 1);
        for wrong in [Message::Ping(Default::default()), Message::text(large.clone())] {
            let (mut lines, _frames, mut browser) = connected();
            browser.send(wrong).unwrap();
            assert_eq!(lines.first(), None);
        }
        let (mut lines, _frames, mut browser) = connected();
        browser.send(Message::text("{}")).unwrap();
        assert_eq!(lines.first().as_deref(), Some("{}"));
        lines.keep(SHORT).unwrap();
        browser.send(Message::text(large.clone())).unwrap();
        assert_eq!(lines.next(), Some(large));
    }
}
