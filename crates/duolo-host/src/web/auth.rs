//! Who may use the web entry. Signing in gives a shell on this computer, so: a code that works once and briefly is
//! traded for a token the browser keeps, and only hashes of tokens are stored here.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// How long a code from `duolo web link` works.
pub const CODE_LIFE: Duration = Duration::from_secs(10 * 60);
/// Codes that can wait to be used at a time.
const CODES: usize = 8;
/// Noted at most this often, so a page left open doesn't write the file all the time.
const USED_EVERY: u64 = 60 * 60;

/// `web.json` in the data folder: whether browsers are served, where, and the ones signed in.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Stored {
    #[serde(default)]
    pub on: bool,
    #[serde(default)]
    pub bind: String,
    #[serde(default)]
    pub port: u16,
    /// Addresses a reverse proxy serves this at (`https://duolo.example.com`).
    #[serde(default)]
    pub origins: Vec<String>,
    #[serde(default)]
    pub sessions: Vec<Session>,
}

/// A browser that signed in.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    /// What the browser calls itself.
    #[serde(default)]
    pub name: String,
    hash: String,
    /// Seconds since 1970.
    #[serde(default)]
    pub created: u64,
    #[serde(default)]
    pub used: u64,
}

impl Session {
    /// Says nothing about the token.
    fn ticket(&self) -> String {
        hash(&format!("pictures {}", self.hash))
    }
}

#[derive(Debug)]
pub struct Auth {
    file: PathBuf,
    stored: Mutex<Stored>,
    codes: Mutex<Vec<(String, Instant)>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// Something nobody can guess, however often they try, for a URL. So wrong ones aren't counted: that would only let
/// strangers keep the user from signing in.
fn secret() -> String {
    // Two v4 UUIDs of 122 random bits each, from the system's generator.
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

fn hash(secret: &str) -> String {
    Sha256::digest(secret).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

impl Auth {
    pub fn open(file: PathBuf) -> Self {
        let stored = std::fs::read(&file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        Self { file, stored: Mutex::new(stored.unwrap_or_default()), codes: Mutex::default() }
    }

    pub fn stored(&self) -> Stored {
        lock(&self.stored).clone()
    }

    /// Changes what is stored, on disk first.
    pub fn update<T>(&self, change: impl FnOnce(&mut Stored) -> T) -> std::io::Result<T> {
        let mut stored = lock(&self.stored);
        let mut next = stored.clone();
        let result = change(&mut next);
        write_private(&self.file, &serde_json::to_vec_pretty(&next)?)?;
        *stored = next;
        Ok(result)
    }

    /// A new code to sign in with, once.
    pub fn code(&self) -> String {
        let code = secret();
        let mut codes = lock(&self.codes);
        codes.retain(|(_, since)| since.elapsed() < CODE_LIFE);
        if codes.len() >= CODES {
            codes.remove(0);
        }
        codes.push((hash(&code), Instant::now()));
        code
    }

    /// Uses a code up; false when it doesn't work (any more).
    pub fn spend(&self, code: &str) -> bool {
        let wanted = hash(code);
        let mut codes = lock(&self.codes);
        let at = codes.iter().position(|(h, since)| *h == wanted && since.elapsed() < CODE_LIFE);
        at.map(|at| codes.remove(at)).is_some()
    }

    /// Trades a code for a token: the browser's session and the token it signs in with from now on.
    pub fn trade(&self, code: &str, name: &str) -> std::io::Result<Option<(String, String)>> {
        if !self.spend(code) {
            return Ok(None);
        }
        let (id, token) = (uuid::Uuid::new_v4().simple().to_string()[..8].to_string(), secret());
        let name = name.chars().filter(|c| !c.is_control()).take(120).collect();
        let session = Session { id: id.clone(), name, hash: hash(&token), created: now(), used: now() };
        self.update(|stored| stored.sessions.push(session))?;
        Ok(Some((id, token)))
    }

    /// The session `token` is of.
    pub fn session(&self, token: &str) -> Option<String> {
        // Compared by hash: how long it takes says nothing about the token.
        let wanted = hash(token);
        let found = lock(&self.stored).sessions.iter().find(|s| s.hash == wanted).cloned()?;
        if now().saturating_sub(found.used) > USED_EVERY {
            let noted = self.update(|stored| {
                if let Some(session) = stored.sessions.iter_mut().find(|s| s.id == found.id) {
                    session.used = now();
                }
            });
            if let Err(err) = noted {
                eprintln!("web: {}: {err}", self.file.display());
            }
        }
        Some(found.id)
    }

    /// What the session `id` shows pictures with, while there is one: an `<img>` can't sign in. The same for each of its
    /// connections, as a page may load a picture only after its connection was lost.
    pub fn ticket(&self, id: &str) -> Option<String> {
        lock(&self.stored).sessions.iter().find(|s| s.id == id).map(Session::ticket)
    }

    /// Whether `ticket` is that of a session there is.
    pub fn shows(&self, ticket: &str) -> bool {
        let wanted = hash(ticket);
        lock(&self.stored).sessions.iter().any(|s| hash(&s.ticket()) == wanted)
    }

    /// Ends a session; false when there is none of that id.
    pub fn revoke(&self, id: &str) -> std::io::Result<bool> {
        self.update(|stored| {
            let before = stored.sessions.len();
            stored.sessions.retain(|s| s.id != id);
            stored.sessions.len() < before
        })
    }
}

/// Writes a file only this user can read, whole or not at all.
fn write_private(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let fresh = file.with_extension(format!("json.{}", std::process::id()));
    let _ = std::fs::remove_file(&fresh);
    let mut out = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&fresh)?;
    let written = out.write_all(bytes).and_then(|()| out.sync_all()).and_then(|()| std::fs::rename(&fresh, file));
    if written.is_err() {
        let _ = std::fs::remove_file(&fresh);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn auth() -> (tempfile::TempDir, Auth) {
        let dir = tempfile::tempdir().unwrap();
        let auth = Auth::open(dir.path().join("web.json"));
        (dir, auth)
    }

    /// A code works once; its token works until revoked, also after a restart; neither is on disk.
    #[test]
    fn a_code_is_traded_once_for_a_token() {
        let (dir, auth) = auth();
        let code = auth.code();
        let (id, token) = auth.trade(&code, "Firefox\n").unwrap().unwrap();
        assert!(auth.trade(&code, "again").unwrap().is_none());
        assert_eq!(auth.session(&token), Some(id.clone()));
        assert_eq!(auth.session(&code), None);

        let file = dir.path().join("web.json");
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(!text.contains(&token) && !text.contains(&code) && text.contains("Firefox"));
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);

        let auth = Auth::open(file);
        assert_eq!(auth.session(&token), Some(id.clone()));
        assert!(auth.revoke(&id).unwrap() && !auth.revoke(&id).unwrap());
        assert_eq!(auth.session(&token), None);
    }
}
