//! Error records waiting to be sent to Duolo's developers, and those sent (docs/error-reporting.md). Every Duolo
//! process adds to `~/.duolo/reports/pending/`, a file per error; only the desktop app sends them (`duolo_host::reports`).

use std::collections::hash_map::DefaultHasher;
use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

use crate::errors::{Error, Record};
use crate::store::{load_json, save_json};
use crate::{Paths, Settings, Store};

/// Different errors that wait at most; more are only in the log.
const MAX_PENDING: usize = 50;
/// Errors sent on one day at most.
pub const MAX_PER_DAY: usize = 20;
/// Sent ones kept for the user to look at.
const KEEP_SENT: usize = 100;
/// One nobody sent in this long says nothing about today's Duolo.
const KEEP_PENDING: Duration = Duration::from_secs(30 * 24 * 3600);

/// How often an error happened on this UTC day.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Report {
    pub day: String,
    pub count: u32,
    pub record: Record,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sent {
    /// When, in UTC.
    pub at: String,
    pub report: Report,
}

/// Whether errors are sent, and if not, why.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    On,
    /// Turned off by the user.
    Off,
    /// `DO_NOT_TRACK` is set, or this is a CI job.
    Environment,
    /// Duolo uses a server of the user's own, or none: nothing goes to the official one.
    OtherServer,
    /// A development build.
    Development,
}

/// Servers run by Duolo's developers.
const OFFICIAL_SERVERS: &[&str] =
    &[crate::config::DEFAULT_SERVER, "https://duolo.ottermind.cn", "https://duo.ottermind.cn", "https://duolo.io"];
const CI: &[&str] = &["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "JENKINS_URL", "TEAMCITY_VERSION"];

pub fn is_official(server: &str) -> bool {
    OFFICIAL_SERVERS.contains(&server.trim_end_matches('/'))
}

pub fn state(settings: &Settings, server: &str) -> State {
    state_in(settings, server, cfg!(debug_assertions), |name| std::env::var(name).ok())
}

fn state_in(settings: &Settings, server: &str, development: bool, env: impl Fn(&str) -> Option<String>) -> State {
    // https://consoledonottrack.com: any value but empty and 0.
    let do_not_track = env("DO_NOT_TRACK").is_some_and(|v| !matches!(v.trim(), "" | "0" | "false"));
    if do_not_track || CI.iter().any(|name| env(name).is_some_and(|v| !matches!(v.trim(), "" | "0" | "false"))) {
        return State::Environment;
    }
    // A server on this computer is one being developed: it is what a development build may send to.
    let local = ["http://localhost:", "http://127.0.0.1:"].iter().any(|start| server.starts_with(start));
    if !local && !is_official(server) {
        return State::OtherServer;
    }
    if development && !local {
        return State::Development;
    }
    if settings.error_reports == Some(false) {
        return State::Off;
    }
    State::On
}

#[derive(Debug, Clone)]
pub struct Reports {
    dir: PathBuf,
}

impl Reports {
    pub fn new(paths: &Paths) -> Self {
        Self { dir: paths.reports() }
    }

    fn pending_dir(&self) -> PathBuf {
        self.dir.join("pending")
    }

    fn sent_dir(&self) -> PathBuf {
        self.dir.join("sent")
    }

    // A complete rename protects readers, but two processes incrementing a count also need a shared lock.
    fn queue(&self) -> Store {
        Store::new(self.dir.join("queue"))
    }

    fn lock(&self) -> Option<crate::store::StoreLock> {
        self.queue().lock().ok()
    }

    pub fn add(&self, record: &Record, count: u32) {
        self.put(Report { day: today(), count, record: record.clone() });
    }

    /// Returns false if this report could not be saved. A more serious error may displace a less serious one.
    pub fn put(&self, report: Report) -> bool {
        // The panic hook runs on the failing thread, which may already hold this lock. It logged first.
        let guard = match report.record.error {
            Error::Panic { .. } => self.queue().try_lock().ok().flatten(),
            _ => self.lock(),
        };
        let Some(_guard) = guard else { return false };
        self.put_locked(report)
    }

    fn put_locked(&self, mut report: Report) -> bool {
        let path = self.path(&report);
        // The upgrade may find another copy of this very record. Read the count after migration.
        let full =
            if !path.exists() && files(&self.pending_dir()).len() >= MAX_PENDING { self.pending() } else { Vec::new() };
        let mut remove = None;
        match load_json::<Option<Report>>(&path) {
            Ok(Some(before)) => {
                report.count = report.count.saturating_add(before.count);
            }
            Err(_) => return false,
            Ok(None) if full.len() >= MAX_PENDING => {
                let Some(victim) = full
                    .into_iter()
                    .filter(|r| priority(&r.record.error) < priority(&report.record.error))
                    .min_by_key(|r| (priority(&r.record.error), r.day.clone()))
                else {
                    return false;
                };
                remove = Some(self.path(&victim));
            }
            _ => {}
        }
        if save_json(&path, &report).is_err() {
            return false;
        }
        if let Some(path) = remove {
            let _ = std::fs::remove_file(path);
        }
        true
    }

    fn path(&self, report: &Report) -> PathBuf {
        self.pending_dir().join(format!("{}.json", key(report)))
    }

    /// The errors to send now: not the ones already sent today, and at most [`MAX_PER_DAY`] a day. Crashes come
    /// before failed commands, most of which the user was told how to deal with.
    pub fn due(&self) -> Vec<Report> {
        let Some(_guard) = self.lock() else { return Vec::new() };
        let sent_today: Vec<String> =
            files(&self.sent_dir()).into_iter().filter(|name| name.starts_with(&today())).collect();
        let mut due = self.pending();
        due.retain(|report| !sent_today.iter().any(|name| name.contains(&key(report))));
        due.sort_by_key(|report| (std::cmp::Reverse(priority(&report.record.error)), report.day.clone()));
        due.truncate(MAX_PER_DAY.saturating_sub(sent_today.len()));
        // Subtract only the accepted portion of an unusually large count.
        for report in &mut due {
            report.count = report.count.min(1_000_000);
        }
        due
    }

    fn pending(&self) -> Vec<Report> {
        let dir = self.pending_dir();
        let mut reports = BTreeMap::new();
        for name in files(&dir) {
            let path = dir.join(name);
            if expired(&path) {
                let _ = std::fs::remove_file(path);
                continue;
            }
            let Ok(Some(mut report)) = pending_report(&path) else { continue };
            // Upgrade pending files written before the key included the day and diagnostic categories.
            let current = self.path(&report);
            if current != path {
                match load_json::<Option<Report>>(&current) {
                    Ok(Some(mut newer)) => {
                        newer.count = newer.count.saturating_add(report.count);
                        if save_json(&current, &newer).is_err() {
                            continue;
                        }
                        let _ = std::fs::remove_file(path);
                        report = newer;
                    }
                    Ok(None) if std::fs::rename(&path, &current).is_ok() => {}
                    _ => continue,
                }
            }
            reports.insert(current, report);
        }
        reports.into_values().collect()
    }

    /// Freeze one batch by renaming its directory. A lost RPC response leaves it available with the same
    /// token, even after a restart. New errors go into a fresh pending directory.
    pub fn offer(&self, token: &str) -> Option<(String, Vec<Report>)> {
        let _guard = self.lock()?;
        let outgoing = self.dir.join("outgoing");
        std::fs::create_dir_all(&outgoing).ok()?;
        let mut batch = None;
        for entry in std::fs::read_dir(&outgoing).ok()? {
            let entry = entry.ok()?;
            if !entry.file_type().ok()?.is_dir() {
                continue;
            }
            let name = entry.file_name().into_string().ok()?;
            if valid_token(&name) {
                batch = Some(name);
                break;
            }
        }
        let id = match batch {
            Some(id) => id,
            None => {
                if !valid_token(token) || self.pending().is_empty() {
                    return None;
                }
                std::fs::rename(self.pending_dir(), outgoing.join(token)).ok()?;
                token.to_string()
            }
        };
        let dir = outgoing.join(&id);
        let mut reports = Vec::new();
        for entry in std::fs::read_dir(dir).ok()? {
            let path = entry.ok()?.path();
            if path.extension().is_some_and(|ext| ext == "json") && !expired(&path) {
                if let Some(record) = pending_report(&path).ok()? {
                    reports.push(record);
                }
            }
        }
        reports.sort_by_key(|r| std::cmp::Reverse(priority(&r.record.error)));
        Some((id, reports))
    }

    /// Keep receipts on the desktop only. A retry after a lost acknowledgement or a full queue resumes
    /// with the records the desktop hasn't already saved, even if the others have since been sent.
    pub fn receive(&self, id: &str, reports: Vec<Report>) -> bool {
        if !valid_token(id) || reports.len() > MAX_PENDING {
            return false;
        }
        let Some(_guard) = self.lock() else { return false };
        let dir = self.dir.join("received");
        for path in files(&dir).into_iter().map(|name| dir.join(name)).filter(|path| expired(path)) {
            let _ = std::fs::remove_file(path);
        }
        let path = dir.join(format!("{id}.json"));
        let Ok(mut received) = load_json::<Vec<String>>(&path) else { return false };
        let mut complete = true;
        for report in reports {
            let item = key(&report);
            if received.contains(&item) {
                continue;
            }
            if !self.put_locked(report) {
                complete = false;
                continue;
            }
            received.push(item);
            if save_json(&path, &received).is_err() {
                return false;
            }
        }
        complete
    }

    pub fn acknowledge(&self, id: &str) {
        if valid_token(id) {
            let Some(_guard) = self.lock() else { return };
            let _ = std::fs::remove_dir_all(self.dir.join("outgoing").join(id));
        }
    }

    /// Takes all that wait, for a desktop that sends them (`take_error_reports`).
    pub fn take(&self) -> Vec<Report> {
        let Some(_guard) = self.lock() else { return Vec::new() };
        let reports = self.pending();
        let _ = std::fs::remove_dir_all(self.pending_dir());
        let _ = std::fs::remove_dir_all(self.dir.join("outgoing"));
        reports
    }

    /// `report` was sent. What happened since it was read goes on waiting.
    pub fn sent(&self, report: &Report) {
        self.sent_as(report, report);
    }

    /// A compatibility retry may have omitted facts. Remove the original and show exactly what was sent.
    pub fn sent_as(&self, original: &Report, report: &Report) {
        let Some(_guard) = self.lock() else { return };
        self.subtract(original);
        let sent = Sent { at: crate::log::utc(SystemTime::now()), report: report.clone() };
        let _ = save_json(&self.sent_dir().join(format!("{}-{}.json", today(), key(original))), &sent);
        let mut names = files(&self.sent_dir());
        names.sort();
        for name in names.iter().rev().skip(KEEP_SENT) {
            let _ = std::fs::remove_file(self.sent_dir().join(name));
        }
    }

    /// `report` won't be sent.
    pub fn dropped(&self, report: &Report) {
        let Some(_guard) = self.lock() else { return };
        self.subtract(report);
    }

    fn subtract(&self, report: &Report) {
        let path = self.path(report);
        if let Ok(Some(mut now)) = load_json::<Option<Report>>(&path) {
            if now.count > report.count {
                now.count -= report.count;
                let _ = save_json(&path, &now);
            } else {
                let _ = std::fs::remove_file(&path);
            }
        }
    }

    /// Forgets those waiting that aren't to be sent.
    pub fn retain(&self, keep: impl Fn(&Report) -> bool) {
        let Some(_guard) = self.lock() else { return };
        self.pending().iter().filter(|report| !keep(report)).for_each(|report| self.subtract(report));
    }

    pub fn clear(&self) {
        let Some(_guard) = self.lock() else { return };
        let _ = std::fs::remove_dir_all(self.pending_dir());
        let _ = std::fs::remove_dir_all(self.dir.join("outgoing"));
        let _ = std::fs::remove_dir_all(self.dir.join("received"));
    }

    /// What was sent, latest first.
    pub fn history(&self) -> Vec<Sent> {
        let dir = self.sent_dir();
        let mut sent: Vec<Sent> =
            files(&dir).iter().filter_map(|name| load_json::<Option<Sent>>(&dir.join(name)).ok().flatten()).collect();
        sent.sort_by(|a, b| b.at.cmp(&a.at));
        sent
    }
}

/// A damaged record must not block an entire remote batch. A temporary read failure can be retried.
fn pending_report(path: &Path) -> anyhow::Result<Option<Report>> {
    match load_json(path) {
        Err(e) if e.is::<serde_json::Error>() => {
            let _ = std::fs::remove_file(path);
            Ok(None)
        }
        other => other,
    }
}

fn valid_token(token: &str) -> bool {
    token.len() == 32 && token.bytes().all(|c| c.is_ascii_hexdigit())
}

fn expired(path: &Path) -> bool {
    std::fs::metadata(path).and_then(|m| m.modified()).is_ok_and(|at| at.elapsed().is_ok_and(|age| age > KEEP_PENDING))
}

/// Highest priority first when sending, lowest first when making room.
pub(crate) fn priority(error: &Error) -> u8 {
    match error {
        Error::Panic { .. } | Error::Native { .. } => 3,
        Error::Ui(_) | Error::UncleanExit => 2,
        Error::Failure { code, .. } if code == "internal" => 1,
        Error::Failure { .. } => 0,
    }
}

/// Stable diagnostic categories only. Versions, elapsed times and the user's recent actions are sample details.
/// Keep this selection in sync with server/src/reports.ts.
pub(crate) fn identity(record: &Record) -> u64 {
    let mut hasher = DefaultHasher::new();
    (&record.version, &record.os, &record.arch, &record.program, &record.error).hash(&mut hasher);
    if let Error::Failure { cause, .. } = &record.error {
        for field in ["agent", "reason", "stage", "host", "doing", "exit", "method", "os_error", "command", "site"] {
            if field == "site" && cause.is_some() {
                continue;
            }
            if let Some(value) = record.facts.get(field) {
                (field, value).hash(&mut hasher);
            }
        }
    }
    hasher.finish()
}

fn key(report: &Report) -> String {
    // The day may come from a remote host. Never interpolate it into a path.
    let mut hasher = DefaultHasher::new();
    (identity(&report.record), &report.day).hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

pub(crate) fn today() -> String {
    crate::log::utc(SystemTime::now())[..10].into()
}

/// The names of the finished files in `dir` (one being written has another ending).
fn files(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    entries.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|name| name.ends_with(".json")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::errors::Program;

    fn record(code: &str) -> Record {
        let error = Error::Failure { name: "command.create_task".into(), code: code.into(), cause: None };
        Record { actions: vec![code.into()], ..Record::new(Program::App, error) }
    }

    fn reports() -> (tempfile::TempDir, Reports) {
        let dir = tempfile::tempdir().unwrap();
        let reports = Reports { dir: dir.path().join("reports") };
        (dir, reports)
    }

    /// The server's tests read the same file: what a client writes is what it takes.
    #[test]
    fn matches_the_contract() {
        let text = include_str!("../../../mobile/contract/reports.json");
        let contract: serde_json::Value = serde_json::from_str(text).unwrap();
        for json in contract["accepted"].as_array().unwrap() {
            if json["record"]["program"] == "phone" {
                continue;
            }
            let report: Report = serde_json::from_value(json.clone()).unwrap();
            assert_eq!(&serde_json::to_value(&report).unwrap(), json);
        }
    }

    #[test]
    fn the_same_error_is_counted_and_sent_once_a_day() {
        let (_dir, reports) = reports();
        reports.add(&record("a"), 1);
        reports.add(&Record { actions: vec![], ..record("a") }, 2);
        let due = reports.due();
        assert_eq!(due.iter().map(|r| r.count).collect::<Vec<_>>(), [3]);

        // It happened twice more while it was being sent.
        reports.add(&record("a"), 2);
        reports.sent(&due[0]);
        assert_eq!(reports.due(), []);
        assert_eq!(reports.take().iter().map(|r| r.count).collect::<Vec<_>>(), [2], "the rest waits for tomorrow");
        assert_eq!(reports.history().iter().map(|s| &s.report).collect::<Vec<_>>(), [&due[0]]);
    }

    #[test]
    fn a_lost_remote_reply_or_acknowledgement_does_not_lose_or_double_count() {
        let (_a, remote) = reports();
        let (_b, desktop) = reports();
        remote.add(&record("a"), 7);
        let id = "a".repeat(32);
        let next = "b".repeat(32);
        let offer = remote.offer(&id).unwrap();
        remote.add(&record("a"), 3);
        assert_eq!(remote.offer(&next).unwrap(), offer);
        assert!(desktop.receive(&id, offer.1.clone()));
        remote.acknowledge(&next);
        assert!(desktop.receive(&id, remote.offer(&next).unwrap().1));
        assert_eq!(desktop.due()[0].count, 7);
        remote.acknowledge(&id);
        let (token, records) = remote.offer(&next).unwrap();
        assert_eq!(token, next);
        assert!(desktop.receive(&next, records));
        assert_eq!(desktop.due()[0].count, 10);
        remote.clear();
        assert_eq!(remote.offer(&next), None);
        assert!(!desktop.receive("../untrusted", vec![]));
    }

    #[test]
    fn daily_records_use_separate_slots_and_a_full_desktop_postpones_the_next_remote_batch() {
        let (_a, remote) = reports();
        let (_b, desktop) = reports();
        for n in 0..MAX_PENDING {
            let day = format!("2026-12-{:02}", n / 2 + 1);
            let record = record(if n % 2 == 0 { "a" } else { "b" });
            assert!(desktop.put(Report { day, count: 1, record }));
        }
        assert_eq!(desktop.pending().len(), MAX_PENDING);
        let due = desktop.due();
        assert_eq!(due.len(), MAX_PER_DAY);
        assert_eq!(due[0].day, "2026-12-01");
        assert_eq!(due.last().unwrap().day, "2026-12-10");

        let id = "a".repeat(32);
        let next = "b".repeat(32);
        remote.add(&record("c"), 3);
        let (_, batch) = remote.offer(&id).unwrap();
        assert!(!desktop.receive(&id, batch.clone()));
        remote.add(&Record::new(Program::Serve, Error::UncleanExit), 1);
        assert_eq!(remote.offer(&next), Some((id.clone(), batch.clone())));

        desktop.sent(&due[0]);
        assert!(desktop.receive(&id, batch));
        remote.acknowledge(&id);
        let (token, later) = remote.offer(&next).unwrap();
        assert_eq!(next, token);
        assert_eq!(later[0].record.error, Error::UncleanExit);
    }

    #[test]
    fn a_panic_does_not_wait_for_the_queue_lock() {
        let (_dir, reports) = reports();
        let error = Error::Panic { at: "crates/duolo-core/src/log.rs:12:5".into(), message: None, frames: vec![] };
        let record = Record::new(Program::App, error);
        let guard = reports.lock().unwrap();
        let start = std::time::Instant::now();
        reports.add(&record, 1);
        let waited = start.elapsed();
        drop(guard);
        assert!(waited < Duration::from_secs(1), "waited for our own lock for {waited:?}");
        assert!(reports.due().is_empty());
        reports.add(&record, 1);
        assert_eq!(reports.due()[0].count, 1);
    }

    #[test]
    fn an_unreadable_record_does_not_block_the_other_records() {
        let (_dir, reports) = reports();
        reports.add(&record("a"), 5);
        std::fs::write(reports.pending_dir().join("damaged.json"), "{").unwrap();
        let (_, records) = reports.offer(&"b".repeat(32)).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].count, 5);
    }

    #[test]
    fn legacy_counts_survive_a_new_failure_before_the_first_upload() {
        let (_dir, reports) = reports();
        reports.add(&record("a"), 5);
        let old = reports.path(&reports.due()[0]);
        std::fs::rename(old, reports.pending_dir().join("old.json")).unwrap();
        reports.add(&record("a"), 2);
        assert_eq!(reports.due().len(), 1);
        assert_eq!(reports.due()[0].count, 7);
        assert_eq!(reports.take()[0].count, 7);
    }

    #[test]
    fn few_wait_and_fewer_are_sent_a_day_crashes_first() {
        let (_dir, reports) = reports();
        for n in 0..MAX_PENDING + 10 {
            reports.add(&record(&format!("code{n}")), 1);
        }
        assert_eq!(reports.pending().len(), MAX_PENDING);
        // Even a full queue admits an internal error and a crash.
        assert!(reports.put(Report { day: today(), count: 1, record: record("internal") }));
        reports.add(&Record::new(Program::App, Error::UncleanExit), 1);
        let due = reports.due();
        assert_eq!(due.len(), MAX_PER_DAY);
        assert_eq!(due[0].record.error, Error::UncleanExit);
        assert_eq!(due[1].record.error, record("internal").error);
        assert_eq!(reports.pending().len(), MAX_PENDING);
        due.iter().for_each(|report| reports.sent(report));
        assert_eq!(reports.due(), []);
    }

    #[test]
    fn errors_are_sent_unless_the_user_or_the_environment_says_no() {
        let official = crate::config::DEFAULT_SERVER;
        let none = |_: &str| None;
        let settings = |on| Settings { error_reports: on, ..Settings::default() };
        assert_eq!(state_in(&settings(Some(true)), official, false, none), State::On);
        assert_eq!(state_in(&settings(Some(false)), official, false, none), State::Off);
        let unset = settings(None);
        assert_eq!(state_in(&unset, official, false, none), State::On);
        assert_eq!(state_in(&unset, "https://duolo.example.com", false, none), State::OtherServer);
        assert_eq!(state_in(&unset, "", false, none), State::OtherServer);
        assert_eq!(state_in(&unset, official, true, none), State::Development);
        assert_eq!(state_in(&unset, "http://localhost:8787", true, none), State::On);
        for name in ["DO_NOT_TRACK", "CI"] {
            let env = |value: &'static str| move |n: &str| (n == name).then(|| value.to_string());
            assert_eq!(state_in(&unset, official, false, env("1")), State::Environment);
            assert_eq!(state_in(&unset, official, false, env("0")), State::On);
        }
    }
}
